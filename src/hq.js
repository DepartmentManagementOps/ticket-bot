// HQ desk: the DMO Roster site ("HQ") is where staff handle tickets. Its server calls this dashboard's API on behalf
// of the staff member signed in there, so every route here works for it unchanged.
//
// Each call is signed with ROSTER_SECRET (.env, the same value as TICKETS_SECRET on HQ), like the roster link
// (src/roster.js), with the person it is for added to what is signed:
//   X-Tickets-Timestamp  seconds since 1970 (refused after 5 minutes)
//   X-Tickets-Signature  hex HMAC-SHA256(secret, timestamp + "." + METHOD + "." + path and query + "." + hex SHA-256 of the body
//                        + "." + the X-HQ-User header, exactly as sent)
//   X-HQ-User            JSON { id: their Discord user ID ("" if their HQ account has none linked), name, avatar,
//                        admin: an HQ admin or owner, office: "" for the Admin side, else the office the desk is open in
//                        (e.g. "DMO", "CPM") }
//
// What they may do is still worked out here: their Discord roles and the ticket types' roster rules (src/access.js),
// plus everything for HQ admins. In an office, only the ticket types given to that office are shown (the type's
// roster rule, "offices"). Without a linked Discord account they can read but not act.
//
// While HQ is linked (Settings → Roster) and "Handle tickets on HQ" is on, staff are sent to HQ: on signing in here,
// from this dashboard's API, and by the "Dashboard" links in Discord. Two groups still use this dashboard:
//   • Discord admins (Manage Server), so the tickets and the switch stay reachable if HQ is down or the link breaks;
//   • ticket openers, to read their own tickets (the link in their closing DM comes here, not to HQ).
const crypto = require('crypto');
const cfg = require('./config');
const settings = require('./settings');
const access = require('./access');
const roster = require('./roster');
const { getTypes } = require('./db');

const SNOWFLAKE = /^\d{17,20}$/;
const MAX_SKEW = 300;

const secret = () => cfg.rosterSecret || '';
const hqBase = () => String(settings.get().rosterUrl || '').replace(/\/+$/, '');
// HQ is the desk: linked, and the switch is on.
const retired = () => roster.configured() && settings.get().hqDesk !== false;
// Where a ticket opens: HQ's /tickets/<id> (it sends them to the office or Admin side that has it), else this dashboard.
const localUrl = (id) => `${cfg.baseUrl}/${id ? `#/t/${id}` : ''}`;   // this dashboard (openers, admins' fallback)
const deskUrl = (id) => (retired() ? `${hqBase()}/tickets${id ? `/${id}` : ''}` : localUrl(id));
// A session user of this dashboard who belongs on HQ instead: staff who aren't Discord admins.
const sendToHq = (acc) => retired() && !acc.admin && access.isStaff(acc);

function same(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

/** The HQ staff member a request is signed for: { id, name, avatar, admin, office }; null if it isn't an HQ call;
 *  false if it claims to be one but the signature or details don't hold. */
function verify(req) {
  const sig = String(req.get('x-tickets-signature') || '').toLowerCase();
  const userHeader = req.get('x-hq-user');
  if (!sig && userHeader == null) return null;
  const ts = String(req.get('x-tickets-timestamp') || '');
  if (secret().length < 32 || !/^[0-9a-f]{64}$/.test(sig) || !/^\d{9,11}$/.test(ts) || userHeader == null) return false;
  if (Math.abs(Date.now() / 1000 - Number(ts)) > MAX_SKEW) return false;
  const body = req.rawBody ? req.rawBody.toString('utf8') : '';
  const bodyHash = crypto.createHash('sha256').update(body).digest('hex');
  const mac = crypto.createHmac('sha256', secret()).update(`${ts}.${req.method}.${req.originalUrl}.${bodyHash}.${userHeader}`).digest('hex');
  if (!same(mac, sig)) return false;
  let u;
  try { u = JSON.parse(userHeader); } catch { return false; }
  if (!u || typeof u !== 'object') return false;
  const id = String(u.id || '');
  if (id && !SNOWFLAKE.test(id)) return false;
  return {
    id,
    name: String(u.name || 'HQ staff').slice(0, 80),
    avatar: /^https:\/\//.test(String(u.avatar || '')) ? String(u.avatar).slice(0, 300) : null,
    admin: u.admin === true,
    office: String(u.office || '').slice(0, 30),
  };
}

const lc = (s) => String(s || '').toLowerCase();
/** The offices a ticket type is given to (its roster rule's "offices"). */
const officesOf = (type) => (type?.roster_rule?.offices || []).map((o) => o.dept);

/** Access for an HQ staff member: their own (Discord roles, roster rules), everything for HQ admins, and in an office,
 *  only the types given to that office. */
async function accessFor(hq, bot) {
  let a = hq.id ? await bot.getAccess(hq.id) : { ...access.NONE };
  if (hq.admin) a = { ...a, admin: true, all: true };
  if (!hq.office) return a;
  const mine = access.typeIds(a);   // null = all
  const only = getTypes().filter((t) => (mine === null || mine.includes(t.id)) && officesOf(t).some((d) => lc(d) === lc(hq.office))).map((t) => t.id);
  return { admin: false, all: false, roleIds: a.roleIds || [], userId: a.userId || hq.id || null, only: new Set(only) };
}

module.exports = { verify, accessFor, retired, deskUrl, localUrl, sendToHq, hqBase, officesOf };
