// Roster link: signed calls, directory sync, roster rules on ticket types, and stats sent back.
// A small fake roster checks signatures the same way the roster site does (_worker.js/tickets.js there).
const { ID } = require('./helpers');
process.env.ROSTER_SECRET = 'r'.repeat(40);
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const crypto = require('crypto');
const settings = require('../src/settings');
const roster = require('../src/roster');
const types = require('../src/types');
const access = require('../src/access');
const { q, getType } = require('../src/db');

const LEAD = '600000000000000101';
const WORKER = '600000000000000102';
const MEMBERS = [
  { discordId: LEAD, emp: '00012', roblox: 'LeadPerson', roster: 'Management', rank: '08 - Lead Engineer', rankNo: 8, depts: [{ dept: 'DMO', title: 'Director' }], leadership: [], loa: null, url: 'https://roster.example/p/LeadPerson' },
  { discordId: WORKER, emp: '00099', roblox: 'NewWorker', roster: 'Worker', rank: '02 - Trainee', rankNo: 2, depts: [], leadership: [], loa: { start: '2026-12-01', end: '2026-12-31' } },
];

let server; let base; const posted = []; let secret = process.env.ROSTER_SECRET;
function verify(req, body) {
  const ts = req.headers['x-tickets-timestamp'];
  const sig = req.headers['x-tickets-signature'];
  const hash = crypto.createHash('sha256').update(body).digest('hex');
  const want = crypto.createHmac('sha256', secret).update(`${ts}.${req.method}.${req.url}.${hash}`).digest('hex');
  return Math.abs(Date.now() / 1000 - Number(ts)) < 300 && sig === want;
}
before(async () => {
  server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const send = (code, o) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
      if (!verify(req, body)) return send(403, { ok: false, error: 'Not allowed.' });
      if (req.method === 'GET' && req.url === '/api/tickets/directory') return send(200, { ok: true, site: { title: 'Test Roster' }, members: MEMBERS });
      if (req.method === 'POST' && req.url === '/api/tickets/stats') { posted.push(JSON.parse(body)); return send(200, { ok: true, stored: 1, unmatched: 0 }); }
      return send(404, { ok: false, error: 'Not found.' });
    });
  });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

test('off until the address and secret are set', () => {
  assert.equal(roster.configured(), false);
  assert.equal(roster.get(LEAD), null);
  assert.deepEqual(roster.matching({ minRank: 1, rosters: [], depts: [], ping: false }), []);
});

test('the roster address must be https (or localhost)', () => {
  assert.match(settings.update({ rosterUrl: 'http://roster.example' }).error, /https/);
  assert.equal(settings.update({ rosterUrl: base }).error, undefined);
  assert.equal(roster.configured(), true);
});

test('syncs the directory and keeps it in the database', async () => {
  const r = await roster.sync();
  assert.equal(r.ok, true);
  assert.equal(r.count, 2);
  assert.equal(roster.get(LEAD).rank, '08 - Lead Engineer');
  assert.equal(roster.get('600000000000000999'), null);
  const st = roster.status();
  assert.equal(st.members, 2);
  assert.equal(st.sync.site.title, 'Test Roster');
  assert.deepEqual(roster.options().rosters, ['Management', 'Worker']);
  assert.deepEqual(roster.options().depts, ['DMO']);
});

test('roster rules: every condition set must hold', () => {
  const rule = (x) => roster.normalizeRule(x);
  assert.equal(rule({}), null);
  assert.equal(rule({ minRank: '', rosters: [], depts: [] }), null);
  assert.deepEqual(roster.matching(rule({ minRank: 6 })), [LEAD]);
  assert.deepEqual(roster.matching(rule({ rosters: ['worker'] })), [WORKER]);
  assert.deepEqual(roster.matching(rule({ depts: ['DMO'], minRank: 9 })), []);
  assert.equal(roster.countMatching(rule({ minRank: 1 })), 2);
});

test('a ticket type with a roster rule lets matching members handle it', () => {
  const { type, error } = types.createType({ name: 'Roster desk', role_ids: [], roster_rule: { minRank: 5, rosters: [], depts: ['DMO'], ping: true } });
  assert.equal(error, undefined);
  assert.deepEqual(getType(type.id).roster_rule, { minRank: 5, rosters: [], depts: ['DMO'], offices: [], ping: true });
  const acc = (id) => ({ admin: false, all: false, roleIds: [], userId: id });
  assert.ok(access.typeIds(acc(LEAD)).includes(type.id));
  assert.ok(!access.typeIds(acc(WORKER)).includes(type.id));
  // Clearing the rule
  types.updateType(type.id, { roster_rule: { minRank: null, rosters: [], depts: [] } });
  assert.equal(getType(type.id).roster_rule, null);
  assert.ok(!access.typeIds(acc(LEAD)).includes(type.id));
  assert.match(types.createType({ name: 'Bad rule', roster_rule: 'yes' }).error, /roster rule/i);
});

test('sends staff ticket stats to the roster', async () => {
  const now = Date.now();
  const add = (o) => Number(q.insertTicket.run({ guild_id: ID.guild, user_id: ID.opener, user_name: 'o', user_avatar: '', subject: 's', type_id: null, type_name: 'x', answers: '[]', created_at: now - 3_600_000, ...o }).lastInsertRowid);
  const t1 = add({});
  q.claim.run({ id: t1, claimed_by: LEAD, claimed_by_name: 'Lead', at: now - 3_000_000, force: 0 });
  q.setFirstResponse.run(now - 3_000_000, t1);
  const r = await roster.pushStats();
  assert.equal(r.ok, true);
  const mine = posted.at(-1).staff.find((x) => x.discordId === LEAD);
  assert.equal(mine.claimed30, 1);
  assert.equal(mine.open, 1);
  assert.equal(mine.medianFirstResponseMin, 10);
});

test('a wrong secret is reported clearly and the last copy is kept', async () => {
  secret = 'something-else-entirely-0000000000000';
  const r = await roster.sync();
  assert.equal(r.ok, false);
  assert.match(r.error, /signature/);
  assert.equal(roster.get(LEAD).emp, '00012');
  assert.equal(roster.status().sync.ok, false);
  secret = process.env.ROSTER_SECRET;
});
