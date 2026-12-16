// Roster integration (DMO Roster, a Cloudflare Pages site).
//
// - Directory: every active roster member with a linked Discord account (rank, roster, departments, LOA…),
//   copied from the roster every few minutes into the `roster_members` table, so it is still there when the
//   roster is down or the bot restarts. Used for roster cards on tickets and for roster access rules on ticket types.
// - Stats: each staff member's ticket figures (claimed, closed, response time, rating), sent to the roster
//   every 15 minutes for the Tickets tab on their roster profile.
//
// Both calls are signed with ROSTER_SECRET (.env), which must equal TICKETS_SECRET on the roster:
//   X-Tickets-Timestamp  seconds since 1970
//   X-Tickets-Signature  hex HMAC-SHA256(secret, timestamp + "." + METHOD + "." + path and query + "." + hex SHA-256 of the body)
// The roster's address is a dashboard setting (Settings → Roster). Off until both are set.
const crypto = require('crypto');
const cfg = require('./config');
const settings = require('./settings');
const { db } = require('./db');
const bus = require('./bus');

db.exec(`
CREATE TABLE IF NOT EXISTS roster_members (
  discord_id TEXT PRIMARY KEY,
  emp        TEXT NOT NULL,
  data       TEXT NOT NULL,   -- JSON, as the roster sent it
  synced_at  INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS roster_state (key TEXT PRIMARY KEY, value TEXT);
`);
const qState = db.prepare('SELECT value FROM roster_state WHERE key = ?');
const qSetState = db.prepare('INSERT INTO roster_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
const getState = (k) => { try { return JSON.parse(qState.get(k)?.value || 'null'); } catch { return null; } };
const setState = (k, v) => qSetState.run(k, JSON.stringify(v));

const SYNC_MS = 5 * 60_000;
const STATS_MS = 15 * 60_000;
const TIMEOUT_MS = 15_000;
// Roster-matched people get their own permission overwrite on each ticket channel; past this, use a Discord role.
const MAX_RULE_USERS = 100;

const baseUrl = () => String(settings.get().rosterUrl || '').replace(/\/+$/, '');
const secret = () => cfg.rosterSecret || '';
const configured = () => !!(baseUrl() && secret().length >= 32);

// ---------- Signed requests ----------
function sign(method, pathAndQuery, body, ts = Math.floor(Date.now() / 1000)) {
  const bodyHash = crypto.createHash('sha256').update(body || '').digest('hex');
  const sig = crypto.createHmac('sha256', secret()).update(`${ts}.${method}.${pathAndQuery}.${bodyHash}`).digest('hex');
  return { 'X-Tickets-Timestamp': String(ts), 'X-Tickets-Signature': sig };
}

async function call(method, pathAndQuery, payload) {
  const body = payload === undefined ? '' : JSON.stringify(payload);
  const res = await fetch(baseUrl() + pathAndQuery, {
    method,
    headers: { ...sign(method, pathAndQuery, body), Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body || undefined,
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const out = await res.json().catch(() => null);
  if (res.status === 404) throw new Error('The roster does not have the tickets link turned on (set TICKETS_SECRET on the roster, then redeploy it)');
  if (res.status === 403) throw new Error('The roster refused the signature: ROSTER_SECRET here must equal TICKETS_SECRET on the roster, and both clocks must be right');
  if (!res.ok || !out || out.ok === false) throw new Error(out?.error || `The roster answered ${res.status}`);
  return out;
}

// ---------- Directory ----------
let members = null; // Map discordId → member, loaded from the table
function load() {
  members = new Map();
  for (const r of db.prepare('SELECT discord_id, data FROM roster_members').all()) {
    try { members.set(r.discord_id, JSON.parse(r.data)); } catch { /* skipped */ }
  }
  return members;
}
const all = () => members || load();

let syncing = null;
async function sync() {
  if (!configured()) return { skipped: true };
  if (syncing) return syncing;
  syncing = (async () => {
    const started = Date.now();
    try {
      const out = await call('GET', '/api/tickets/directory');
      const list = Array.isArray(out.members) ? out.members.filter((m) => m && /^\d{17,20}$/.test(String(m.discordId || ''))) : [];
      const now = Date.now();
      const ins = db.prepare('INSERT OR REPLACE INTO roster_members (discord_id, emp, data, synced_at) VALUES (?, ?, ?, ?)');
      db.transaction(() => {
        db.prepare('DELETE FROM roster_members').run();
        for (const m of list) ins.run(String(m.discordId), String(m.emp || ''), JSON.stringify(m), now);
      })();
      load();
      // Each office's ranks, highest first, for office rank rules.
      if (out.deptRanks && typeof out.deptRanks === 'object') setState('deptRanks', out.deptRanks);
      setState('sync', { ok: true, at: now, ms: now - started, count: list.length, site: out.site || null, error: null });
      bus.emit('config', { keys: ['roster'] });
      return { ok: true, count: list.length };
    } catch (err) {
      const prev = getState('sync') || {};
      setState('sync', { ...prev, ok: false, failedAt: Date.now(), error: err.message || String(err) });
      console.error(`Roster sync failed: ${err.message || err}`);
      return { ok: false, error: err.message || String(err) };
    } finally {
      syncing = null;
    }
  })();
  return syncing;
}

// A member by Discord user ID, or null (not linked on the roster, or the link is off).
const get = (discordId) => (configured() ? all().get(String(discordId)) || null : null);

// ---------- Ticket type rules ----------
const lc = (s) => String(s || '').toLowerCase();
// rule: { minRank, rosters: [..], depts: [..], offices: [{ dept, min }], ping } — every condition that is set must hold.
// offices: the HQ offices (DMO, CPM, …) the type is given to, each from a lowest office rank (min: a rank title, "" = any);
// holding one of them is enough. They also decide which office desks on HQ show the type (src/hq.js). null/empty = no rule.
function normalizeRule(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const list = (v) => (Array.isArray(v) ? [...new Set(v.map((x) => String(x).trim()).filter(Boolean))].slice(0, 25) : []);
  const minRank = raw.minRank === '' || raw.minRank == null ? null : Number(raw.minRank);
  const seen = new Set();
  const offices = (Array.isArray(raw.offices) ? raw.offices : []).map((o) => ({ dept: String(o?.dept || '').trim().slice(0, 30), min: String(o?.min || '').trim().slice(0, 80) }))
    .filter((o) => o.dept && !seen.has(lc(o.dept)) && seen.add(lc(o.dept))).slice(0, 10);
  const rule = {
    minRank: Number.isInteger(minRank) && minRank >= 0 && minRank <= 99 ? minRank : null,
    rosters: list(raw.rosters),
    depts: list(raw.depts),
    offices,
    ping: raw.ping === true,
  };
  return rule.minRank === null && !rule.rosters.length && !rule.depts.length && !rule.offices.length ? null : rule;
}

// Each office's ranks, highest first (from the roster's directory), to tell whether someone is at or above a lowest rank.
const deptRanks = () => getState('deptRanks') || {};
function officeRankOk(ranks, title, min) {
  if (!min) return true;
  const list = (ranks || []).map(lc), at = list.indexOf(lc(title)), need = list.indexOf(lc(min));
  return at >= 0 && need >= 0 && at <= need;
}
function memberMatches(rule, m) {
  if (!rule || !m) return false;
  if (rule.minRank !== null && !(Number(m.rankNo) >= rule.minRank)) return false;
  if (rule.rosters.length && !rule.rosters.some((r) => lc(r) === lc(m.roster))) return false;
  if (rule.depts.length && !(m.depts || []).some((d) => rule.depts.some((x) => lc(x) === lc(d.dept)))) return false;
  if (rule.offices?.length) {
    const ranks = deptRanks(), rankKey = (dept) => Object.keys(ranks).find((k) => lc(k) === lc(dept));
    if (!(m.depts || []).some((d) => rule.offices.some((o) => lc(o.dept) === lc(d.dept) && officeRankOk(ranks[rankKey(d.dept)], d.title, o.min)))) return false;
  }
  return true;
}
const matches = (rule, discordId) => !!rule && memberMatches(rule, get(discordId));
// Discord IDs of everyone the rule lets in (capped; see MAX_RULE_USERS).
function matching(rule) {
  if (!rule) return [];
  const out = [];
  if (configured()) for (const [id, m] of all()) if (memberMatches(rule, m)) out.push(id);
  return out.slice(0, MAX_RULE_USERS);
}
const countMatching = (rule) => { let n = 0; if (rule && configured()) for (const m of all().values()) if (memberMatches(rule, m)) n++; return n; };

// What rules can be built from: the rosters, ranks and departments in the directory.
function options() {
  const rosters = new Set(), depts = new Set(), ranks = new Map();
  for (const m of all().values()) {
    if (m.roster) rosters.add(m.roster);
    (m.depts || []).forEach((d) => d.dept && depts.add(d.dept));
    if (Number.isInteger(m.rankNo) && m.rank) ranks.set(m.rankNo, m.rank);
  }
  const offices = Object.entries(deptRanks()).map(([dept, ranks]) => ({ dept, ranks: Array.isArray(ranks) ? ranks.map(String) : [] }));
  return {
    offices,
    rosters: [...rosters].sort(),
    depts: [...depts].sort((a, b) => a.localeCompare(b)),
    ranks: [...ranks].sort((a, b) => a[0] - b[0]).map(([no, name]) => ({ no, name })),
  };
}

// ---------- Ticket stats for the roster ----------
const DAY = 86_400_000;
function staffStats(now = Date.now()) {
  const since = now - 30 * DAY;
  const by = new Map();
  const row = (id) => {
    if (!by.has(id)) by.set(id, { discordId: id, claimed30: 0, closed30: 0, claimedAll: 0, closedAll: 0, open: 0, frtSamples: [], ratings: 0, ratingSum: 0, lastAt: 0 });
    return by.get(id);
  };
  const tickets = db.prepare(`SELECT claimed_by, claimed_at, closed_by_id, closed_at, status, created_at, first_response_at, rating
    FROM tickets WHERE guild_id = ? AND (claimed_by IS NOT NULL OR closed_by_id IS NOT NULL)`).all(cfg.guildId);
  for (const t of tickets) {
    if (t.claimed_by) {
      const r = row(t.claimed_by);
      r.claimedAll++;
      if ((t.claimed_at || t.created_at) >= since) r.claimed30++;
      if (t.status === 'open') r.open++;
      if (t.rating) { r.ratings++; r.ratingSum += t.rating; }
      if (t.first_response_at && t.created_at >= since) r.frtSamples.push(t.first_response_at - t.created_at);
      r.lastAt = Math.max(r.lastAt, t.claimed_at || 0);
    }
    if (t.closed_by_id && t.status === 'closed') {
      const r = row(t.closed_by_id);
      r.closedAll++;
      if (t.closed_at >= since) r.closed30++;
      r.lastAt = Math.max(r.lastAt, t.closed_at || 0);
    }
  }
  // Replies count as activity too.
  for (const m of db.prepare(`SELECT author_id, COUNT(*) AS n, MAX(created_at) AS last FROM messages
    WHERE is_staff = 1 AND created_at >= ? AND author_id IS NOT NULL GROUP BY author_id`).all(since)) {
    const r = row(m.author_id);
    r.replies30 = m.n;
    r.lastAt = Math.max(r.lastAt, m.last || 0);
  }
  const median = (a) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); const i = s.length >> 1; return s.length % 2 ? s[i] : (s[i - 1] + s[i]) / 2; };
  return [...by.values()].map((r) => ({
    discordId: r.discordId,
    claimed30: r.claimed30, closed30: r.closed30, replies30: r.replies30 || 0,
    claimedAll: r.claimedAll, closedAll: r.closedAll, open: r.open,
    medianFirstResponseMin: r.frtSamples.length ? Math.round(median(r.frtSamples) / 60_000) : null,
    rating: r.ratings ? Math.round((r.ratingSum / r.ratings) * 10) / 10 : null, ratings: r.ratings,
    lastActiveAt: r.lastAt ? new Date(r.lastAt).toISOString() : null,
  }));
}

async function pushStats() {
  if (!configured() || !settings.get().rosterStats) return { skipped: true };
  try {
    const staff = staffStats();
    // desk: where HQ reaches this dashboard for its ticket desk (src/hq.js).
    const out = await call('POST', '/api/tickets/stats', { at: new Date().toISOString(), windowDays: 30, staff, desk: cfg.baseUrl });
    setState('stats', { ok: true, at: Date.now(), sent: staff.length, stored: out.stored ?? null, unmatched: out.unmatched ?? null, error: null });
    return { ok: true, sent: staff.length, stored: out.stored };
  } catch (err) {
    const prev = getState('stats') || {};
    setState('stats', { ...prev, ok: false, failedAt: Date.now(), error: err.message || String(err) });
    console.error(`Roster stats push failed: ${err.message || err}`);
    return { ok: false, error: err.message || String(err) };
  }
}

function status() {
  return {
    configured: configured(),
    url: baseUrl() || null,
    secretSet: !!secret(),
    secretOk: secret().length >= 32,
    members: all().size,
    sync: getState('sync'),
    stats: settings.get().rosterStats ? getState('stats') : { off: true },
  };
}

let timers = [];
function start() {
  timers.forEach(clearInterval);
  timers = [
    setInterval(() => { sync(); }, SYNC_MS),
    setInterval(() => { pushStats(); }, STATS_MS),
  ];
  timers.forEach((t) => t.unref());
  setTimeout(() => { sync().then(() => pushStats()); }, 5_000).unref();
  // A new address or switch on the dashboard: sync straight away.
  bus.on('config', ({ keys } = {}) => {
    if (keys?.some((k) => k === 'rosterUrl' || k === 'rosterStats')) sync().then(() => pushStats());
  });
}

module.exports = {
  start, sync, pushStats, status, get, matches, matching, countMatching, options, normalizeRule, memberMatches, staffStats, sign, configured,
  MAX_RULE_USERS,
};
