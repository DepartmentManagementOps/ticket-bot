// HQ desk: signed calls from HQ for the staff member signed in there, office rules on ticket types, and the
// dashboard handing over to HQ while it is the desk (src/hq.js).
const { ID, sessionCookie } = require('./helpers');
process.env.ROSTER_SECRET = 'h'.repeat(40);
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const crypto = require('crypto');
const settings = require('../src/settings');
const roster = require('../src/roster');
const types = require('../src/types');
const access = require('../src/access');
const hq = require('../src/hq');

const SENIOR = '600000000000000201';   // DMO Senior Data Operator
const JUNIOR = '600000000000000202';   // DMO Junior Data Operator
const CPMO = '600000000000000203';     // CPM Compliance Officer
const NOBODY = '600000000000000209';
const MEMBERS = [
  { discordId: SENIOR, emp: '00021', roblox: 'Senior', roster: 'Management', rank: '09 - System Overseer', rankNo: 9, depts: [{ dept: 'DMO', title: 'Senior Data Operator' }] },
  { discordId: JUNIOR, emp: '00022', roblox: 'Junior', roster: 'Management', rank: '06 - System Supervisor', rankNo: 6, depts: [{ dept: 'DMO', title: 'Junior Data Operator' }] },
  { discordId: CPMO, emp: '00023', roblox: 'Officer', roster: 'Management', rank: '07 - System Inspector', rankNo: 7, depts: [{ dept: 'CPM', title: 'Compliance Officer' }] },
];
const DEPT_RANKS = {
  DMO: ['Head of Management Operations', 'Deputy Head of Management Operations', 'Senior Data Operator', 'Data Operator', 'Junior Data Operator'],
  CPM: ['Head of Compliance', 'Deputy Head of Compliance', 'Senior Compliance Officer', 'Compliance Officer', 'Junior Compliance Officer'],
};

// A fake roster (directory with office ranks), and the dashboard itself with a stub bot.
let rosterServer, rosterBase, web, base;
const bot = {
  isReady: () => true, status: { error: null }, brandName: () => 'Test',
  // ID.admin has Manage Server; ID.person has the General type's role (staff); anyone else is a ticket opener.
  getAccess: async (id) => (id === ID.admin ? { admin: true, all: true, roleIds: [], userId: id }
    : { ...access.NONE, roleIds: id === ID.person ? [ID.modRole] : [], userId: id }),
};
before(async () => {
  rosterServer = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(req.url === '/api/tickets/directory' ? { ok: true, members: MEMBERS, deptRanks: DEPT_RANKS } : { ok: true, stored: 0 }));
  });
  await new Promise((ok) => rosterServer.listen(0, '127.0.0.1', ok));
  rosterBase = `http://127.0.0.1:${rosterServer.address().port}`;
  web = require('../src/web')(bot);
  await new Promise((r) => web.once('listening', r));
  base = `http://127.0.0.1:${web.address().port}`;
});
after(() => { rosterServer.close(); web.closeAllConnections?.(); web.close(); });

// Signs like HQ's server (_worker.js/ticketdesk.js there).
function signed(method, path, user, body, secret = process.env.ROSTER_SECRET, ts = Math.floor(Date.now() / 1000)) {
  const text = body ? JSON.stringify(body) : '';
  const u = JSON.stringify(user);
  const hash = crypto.createHash('sha256').update(text).digest('hex');
  const sig = crypto.createHmac('sha256', secret).update(`${ts}.${method}.${path}.${hash}.${u}`).digest('hex');
  return fetch(base + path, { method, body: text || undefined, headers: { 'X-Tickets-Timestamp': String(ts), 'X-Tickets-Signature': sig, 'X-HQ-User': u, 'X-Requested-With': 'fetch', ...(text ? { 'Content-Type': 'application/json' } : {}) } });
}
const who = (o) => ({ id: '', name: 'HQ person', avatar: '', admin: false, office: '', ...o });

let dmoType, cpmType, plainType;
test('office rules: offices and their lowest rank', async () => {
  settings.update({ rosterUrl: rosterBase });
  assert.equal((await roster.sync()).ok, true);
  assert.deepEqual(roster.options().offices.map((o) => o.dept), ['DMO', 'CPM']);
  const rule = (x) => roster.normalizeRule(x);
  assert.deepEqual(rule({ offices: [{ dept: 'DMO', min: '' }, { dept: 'dmo', min: 'x' }] }).offices, [{ dept: 'DMO', min: '' }]);   // one entry per office
  assert.deepEqual(roster.matching(rule({ offices: [{ dept: 'DMO', min: '' }] })).sort(), [SENIOR, JUNIOR].sort());
  assert.deepEqual(roster.matching(rule({ offices: [{ dept: 'DMO', min: 'Data Operator' }] })), [SENIOR]);
  assert.deepEqual(roster.matching(rule({ offices: [{ dept: 'DMO', min: 'Senior Data Operator' }, { dept: 'CPM', min: 'Senior Compliance Officer' }] })), [SENIOR]);
  assert.deepEqual(roster.matching(rule({ offices: [{ dept: 'CPM', min: 'Compliance Officer' }] })), [CPMO]);
  // With a roster rank too, both must hold.
  assert.deepEqual(roster.matching(rule({ minRank: 10, offices: [{ dept: 'DMO', min: '' }] })), []);
  dmoType = types.createType({ name: 'Roster help', roster_rule: { offices: [{ dept: 'DMO', min: 'Data Operator' }] } }).type;
  cpmType = types.createType({ name: 'Appeals', roster_rule: { offices: [{ dept: 'CPM', min: '' }] } }).type;
  plainType = types.createType({ name: 'General', role_ids: [ID.modRole] }).type;
  assert.deepEqual(hq.officesOf(dmoType), ['DMO']);
});

test('signed HQ calls: identity, office desks and admins', async () => {
  // A DMO senior in the DMO desk sees the DMO type only.
  let r = await signed('GET', '/api/me', who({ id: SENIOR, office: 'DMO' }));
  let me = await r.json();
  assert.equal(r.status, 200);
  assert.deepEqual(me.typeIds, [dmoType.id]);
  assert.equal(me.isAdmin, false);
  // A DMO junior is below the type's rank: nothing.
  me = await (await signed('GET', '/api/me', who({ id: JUNIOR, office: 'DMO' }))).json();
  assert.deepEqual(me.typeIds, []);
  // An HQ admin: everything on the Admin side; in an office, only that office's types, and no settings.
  me = await (await signed('GET', '/api/me', who({ id: NOBODY, admin: true }))).json();
  assert.equal(me.isAdmin, true);
  assert.equal(me.typeIds, null);
  me = await (await signed('GET', '/api/me', who({ id: NOBODY, admin: true, office: 'CPM' }))).json();
  assert.deepEqual(me.typeIds, [cpmType.id]);
  assert.equal((await signed('GET', '/api/admin/settings', who({ id: NOBODY, admin: true, office: 'CPM' }))).status, 403);
  assert.equal((await signed('GET', '/api/admin/settings', who({ id: NOBODY, admin: true }))).status, 200);
});

test('signed HQ calls: refused when tampered, stale or unlinked', async () => {
  // Wrong secret, old timestamp, or a changed user header after signing.
  assert.equal((await signed('GET', '/api/me', who({ id: SENIOR }), null, 'x'.repeat(40))).status, 403);
  assert.equal((await signed('GET', '/api/me', who({ id: SENIOR }), null, undefined, Math.floor(Date.now() / 1000) - 600)).status, 403);
  const u = JSON.stringify(who({ id: SENIOR }));
  const ts = Math.floor(Date.now() / 1000), hash = crypto.createHash('sha256').update('').digest('hex');
  const sig = crypto.createHmac('sha256', process.env.ROSTER_SECRET).update(`${ts}.GET./api/me.${hash}.${u}`).digest('hex');
  const forged = await fetch(base + '/api/me', { headers: { 'X-Tickets-Timestamp': String(ts), 'X-Tickets-Signature': sig, 'X-HQ-User': JSON.stringify(who({ id: SENIOR, admin: true })) } });
  assert.equal(forged.status, 403);
  // No linked Discord account: can read, can't act.
  assert.equal((await signed('GET', '/api/me', who({ admin: true }))).status, 200);
  const act = await signed('POST', '/api/tickets/1/claim', who({ admin: true }), {});
  assert.equal(act.status, 403);
  assert.match((await act.json()).error, /Link your HQ account/);
});

test('while HQ is the desk, staff are sent there; admins and openers keep this dashboard', async () => {
  assert.equal(hq.retired(), true);
  assert.equal(hq.deskUrl(12), `${rosterBase}/tickets/12`);
  assert.equal(hq.localUrl(12), 'http://localhost/#/t/12');
  const as = (id) => ({ headers: { Cookie: sessionCookie({ id, name: 'x', avatar: '' }), 'X-Requested-With': 'fetch' } });
  // The page and sign-in stay up, and say where staff go.
  assert.equal((await fetch(base + '/', { redirect: 'manual' })).status, 200);
  assert.equal((await (await fetch(base + '/api/config')).json()).hqDesk, `${rosterBase}/tickets`);
  // Staff who aren't admins are sent to HQ.
  const staffMe = await fetch(base + '/api/me', as(ID.person));
  assert.equal(staffMe.status, 403);
  assert.equal((await staffMe.json()).hq, `${rosterBase}/tickets`);
  // Discord admins keep the dashboard (the fallback if HQ is down), settings included.
  const adminMe = await fetch(base + '/api/me', as(ID.admin));
  assert.equal(adminMe.status, 200);
  assert.equal((await adminMe.json()).isAdmin, true);
  assert.equal((await fetch(base + '/api/admin/settings', as(ID.admin))).status, 200);
  // Openers can still read their own tickets.
  const opener = await fetch(base + '/api/me', as(ID.opener));
  assert.equal(opener.status, 200);
  assert.equal((await opener.json()).isStaff, false);
  assert.equal((await fetch(base + '/api/tickets', as(ID.opener))).status, 200);
  // Turned off: everyone is back on this dashboard.
  settings.update({ hqDesk: false });
  assert.equal(hq.retired(), false);
  assert.equal(hq.deskUrl(12), 'http://localhost/#/t/12');
  assert.equal((await fetch(base + '/api/me', as(ID.person))).status, 200);
  assert.equal((await (await fetch(base + '/api/config')).json()).hqDesk, null);
  settings.update({ hqDesk: true });
});
