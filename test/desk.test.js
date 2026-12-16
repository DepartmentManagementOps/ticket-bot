// HQ desk additions: reopen, people on a ticket, assigning, files with replies, tags (list, tickets, filters,
// analytics, CSV) and the backup as JSON. Signed calls as HQ makes them, against a stub bot.
const { ID } = require('./helpers');
process.env.ROSTER_SECRET = 'h'.repeat(40);
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const access = require('../src/access');
const tags = require('../src/tags');
const { q } = require('../src/db');

const STAFF = '600000000000000301';
const calls = [];
const bot = {
  isReady: () => true, status: { error: null }, brandName: () => 'Test',
  getAccess: async (id) => ({ ...access.NONE, userId: id }),
  lookupUser: async (id) => ({ id, name: 'Looked Up' }),
  searchMembers: async (v) => [{ id: STAFF, name: `Found ${v}` }],
  reopenTicket: async (id, staff) => { calls.push(['reopen', id, staff.name]); q.reopen.run({ id, at: Date.now() }); return true; },
  ticketPeople: async () => [{ id: STAFF, name: 'Added' }],
  setPerson: async (id, staff, userId, adding) => { calls.push(['person', id, userId, adding]); return true; },
  ticketHandlers: async () => [{ id: STAFF, name: 'Teammate' }],
  assignTicket: async (id, staff, to) => { calls.push(['assign', id, to.id, to.name]); return true; },
  tagTicket: (id, staff, list) => { q.setTags.run(JSON.stringify(list), id); return true; },
  sendFromWeb: async (id, staff, content, files) => { calls.push(['send', id, content, files.map((f) => `${f.name}:${f.data.length}`)]); return { id: 'm1', content, attachments: '[]' }; },
  addNote: (id, staff, content) => ({ id: 'n1', content, attachments: '[]' }),
};

let web, base;
before(async () => {
  web = require('../src/web')(bot);
  await new Promise((r) => web.once('listening', r));
  base = `http://127.0.0.1:${web.address().port}`;
});
after(() => { web.closeAllConnections?.(); web.close(); });

function signed(method, path, body, user = { id: ID.admin, name: 'Alpha', avatar: '', admin: true, office: '' }) {
  const text = body ? JSON.stringify(body) : '';
  const ts = Math.floor(Date.now() / 1000);
  const u = JSON.stringify(user);
  const hash = crypto.createHash('sha256').update(text).digest('hex');
  const sig = crypto.createHmac('sha256', process.env.ROSTER_SECRET).update(`${ts}.${method}.${path}.${hash}.${u}`).digest('hex');
  return fetch(base + path, { method, body: text || undefined, headers: { 'X-Tickets-Timestamp': String(ts), 'X-Tickets-Signature': sig, 'X-HQ-User': u, 'X-Requested-With': 'fetch', ...(text ? { 'Content-Type': 'application/json' } : {}) } });
}
const j = async (res) => ({ status: res.status, body: await res.json() });
const ticket = (o = {}) => Number(q.insertTicket.run({ guild_id: ID.guild, user_id: ID.opener, user_name: 'Opener', user_avatar: null, subject: 'Help', type_id: null, type_name: 'General', answers: null, created_at: Date.now(), ...o }).lastInsertRowid);

test('reopen: only closed tickets, and the close details go', async () => {
  const id = ticket();
  assert.equal((await j(await signed('POST', `/api/tickets/${id}/reopen`, {}))).status, 400, 'open tickets are not reopened');
  q.close.run({ id, closed_at: Date.now(), closed_by: 'Alpha', closed_by_id: ID.admin, close_reason: 'Done' });
  q.rate.run(4, Date.now(), id, ID.opener);
  const r = await j(await signed('POST', `/api/tickets/${id}/reopen`, {}));
  assert.equal(r.status, 200);
  const t = q.getTicket.get(id);
  assert.equal(t.status, 'open');
  assert.equal(t.closed_at, null);
  assert.equal(t.close_reason, null);
  assert.equal(t.rating, null, 'can be rated again');
});

test('people: listed, added and removed by ID', async () => {
  const id = ticket();
  assert.deepEqual((await j(await signed('GET', `/api/tickets/${id}/people`))).body.people, [{ id: STAFF, name: 'Added' }]);
  assert.equal((await signed('POST', `/api/tickets/${id}/people`, { user_id: 'nope' })).status, 400);
  assert.equal((await signed('POST', `/api/tickets/${id}/people`, { user_id: STAFF, add: false })).status, 200);
  assert.deepEqual(calls.at(-1), ['person', id, STAFF, false]);
  // Staff search the server for someone to add.
  assert.equal((await j(await signed('GET', '/api/members?q=ann'))).body.members[0].name, 'Found ann');
});

test('assign: only to the type’s team', async () => {
  const id = ticket();
  assert.equal((await signed('POST', `/api/tickets/${id}/assign`, { user_id: '600000000000000999' })).status, 400);
  assert.equal((await signed('POST', `/api/tickets/${id}/assign`, { user_id: STAFF })).status, 200);
  assert.deepEqual(calls.at(-1), ['assign', id, STAFF, 'Teammate']);
});

test('replies carry files; notes don’t; size and count are capped', async () => {
  const id = ticket();
  const file = (n, bytes = 10) => ({ name: n, data: Buffer.alloc(bytes, 1).toString('base64') });
  let r = await signed('POST', `/api/tickets/${id}/messages`, { content: '', files: [file('a/b.png')] });
  assert.equal(r.status, 200, 'a file alone is a reply');
  assert.deepEqual(calls.at(-1), ['send', id, '', ['a_b.png:10']]);
  r = await j(await signed('POST', `/api/tickets/${id}/messages`, { content: 'x', note: true, files: [file('a.png')] }));
  assert.equal(r.status, 400);
  r = await j(await signed('POST', `/api/tickets/${id}/messages`, { content: 'x', files: [1, 2, 3, 4, 5].map((n) => file(`${n}.png`)) }));
  assert.match(r.body.error, /Up to 4/);
  r = await j(await signed('POST', `/api/tickets/${id}/messages`, { content: 'x', files: [file('big.bin', 8.5 * 1024 * 1024)] }));
  assert.match(r.body.error, /8 MB/);
  r = await j(await signed('POST', `/api/tickets/${id}/messages`, { content: 'x', files: [file('huge.bin', 10 * 1024 * 1024)] }));
  assert.equal(r.status, 413, 'over the body limit');
  assert.match(r.body.error, /8 MB/);
  // Other routes keep the small body limit (413 from express).
  r = await signed('POST', `/api/tickets/${id}/rename`, { subject: 'x'.repeat(40000) });
  assert.notEqual(r.status, 200);
});

test('tags: the list, renames and removals carry to tickets; filters, analytics and CSV', async () => {
  let r = await j(await signed('PUT', '/api/admin/tags', { tags: [{ name: 'Bug' }, { name: 'Rank change' }, { name: 'Other' }] }));
  assert.deepEqual(r.body.tags, ['Bug', 'Rank change', 'Other']);
  assert.equal((await signed('PUT', '/api/admin/tags', { tags: [{ name: 'a' }, { name: 'A' }] })).status, 400, 'no repeats');
  const a = ticket(), b = ticket();
  r = await j(await signed('POST', `/api/tickets/${a}/tags`, { tags: ['bug', 'Rank change', 'Unknown'] }));
  assert.deepEqual(r.body.tags, ['Bug', 'Rank change'], 'only listed tags, in the list’s spelling');
  await signed('POST', `/api/tickets/${b}/tags`, { tags: ['Other'] });
  // Filter the list by tag.
  r = await j(await signed('GET', '/api/tickets?status=all&tag=rank%20change'));
  assert.deepEqual(r.body.tickets.map((t) => t.id), [a]);
  assert.deepEqual(r.body.tickets[0].tags, ['Bug', 'Rank change']);
  await signed('POST', `/api/tickets/${b}/tags`, { tags: ['Bug', 'Rank change', 'Other', 'bug'] });
  // Rename Bug → Defect, remove Other.
  await signed('PUT', '/api/admin/tags', { tags: [{ name: 'Defect', was: 'Bug' }, { name: 'Rank change', was: 'Rank change' }] });
  assert.deepEqual(tags.parse(q.getTicket.get(a).tags), ['Defect', 'Rank change']);
  assert.deepEqual(tags.parse(q.getTicket.get(b).tags), ['Defect', 'Rank change']);
  r = await j(await signed('GET', '/api/analytics?days=7'));
  assert.ok(r.body.byTag.some((x) => x.tag === 'Defect' && x.opened >= 2));
  r = await j(await signed('GET', '/api/analytics?days=7&tag=Defect'));
  assert.equal(r.body.totals.opened, 2);
  const csv = await (await signed('GET', '/api/analytics/export.csv?days=7&tag=Defect')).text();
  assert.match(csv, /"Tags"/);
  assert.match(csv, /"Defect, Rank change"/);
  assert.deepEqual((await j(await signed('GET', '/api/tags'))).body.tags, ['Defect', 'Rank change']);
});

test('stats count tickets waiting for a reply', async () => {
  const r = await j(await signed('GET', '/api/stats'));
  assert.ok(r.body.unanswered >= 1);
});

test('backup as JSON for HQ', async () => {
  const r = await j(await signed('GET', '/api/admin/backup?as=json'));
  assert.equal(r.status, 200);
  assert.match(r.body.name, /^tickets-backup-.*\.db$/);
  assert.equal(Buffer.from(r.body.data, 'base64').subarray(0, 15).toString(), 'SQLite format 3');
});
