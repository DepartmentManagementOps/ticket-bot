// Dashboard API against a stub bot: auth, CSRF, admin-only routes, settings + audit log, system info and backups.
const { ID, sessionCookie } = require('./helpers');
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const settings = require('../src/settings');
const access = require('../src/access');

const ADMIN = { id: ID.admin, name: 'Admin', avatar: '' };
const USER = { id: ID.rando, name: 'Someone', avatar: '' };

const bot = {
  isReady: () => true,
  status: { error: null },
  brandName: () => settings.get().brandName || 'Test Server',
  getAccess: async (id) => (id === ID.admin ? { admin: true, all: true, roleIds: [], userId: id } : { ...access.NONE, userId: id }),
  health: () => ({ ready: true, ping: 42, tag: 'Bot#0001', guild: 'Test Server', members: 10, openTickets: 0, error: null }),
  guildMeta: () => ({ ready: true, guildName: 'Test Server', staffRoleId: null, roles: [], categories: [], channels: [] }),
  lookupUser: async (id) => ({ id, name: 'Looked Up' }),
  searchMembers: async () => [],
  listPanels: () => [],
};

let server; let base;
before(async () => {
  server = require('../src/web')(bot);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => { server.closeAllConnections?.(); server.close(); });

function call(method, path, { user, body, csrf = true } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (csrf) headers['X-Requested-With'] = 'fetch';
  if (user) headers.Cookie = sessionCookie(user);
  return fetch(base + path, { method, headers, body: body ? JSON.stringify(body) : undefined });
}
const json = async (res) => ({ status: res.status, body: await res.json() });

test('health check reports version and database', async () => {
  const { status, body } = await json(await call('GET', '/healthz'));
  assert.equal(status, 200);
  assert.equal(body.ok, true);
  assert.equal(body.db, true);
  assert.match(body.version, /^\d+\.\d+\.\d+$/);
});

test('security headers', async () => {
  const res = await call('GET', '/healthz');
  assert.match(res.headers.get('content-security-policy'), /script-src 'self'/);
  assert.equal(res.headers.get('x-frame-options'), 'DENY');
  assert.equal(res.headers.get('x-powered-by'), null);
});

test('auth, CSRF and admin checks', async () => {
  assert.equal((await call('GET', '/api/me')).status, 401);
  assert.equal((await call('GET', '/api/admin/settings', { user: USER })).status, 403);
  assert.equal((await call('PUT', '/api/admin/settings', { user: ADMIN, body: { maxOpen: 2 }, csrf: false })).status, 403, 'no CSRF header');
  const forged = (await call('GET', '/api/me', { user: ADMIN })).status;
  assert.equal(forged, 200);
  // A tampered cookie is rejected.
  const bad = await fetch(`${base}/api/me`, { headers: { Cookie: sessionCookie(ADMIN).replace(/tk\.sig=[^;]+/, 'tk.sig=nope') } });
  assert.equal(bad.status, 401);
});

test('settings changes are validated and audited', async () => {
  let r = await json(await call('PUT', '/api/admin/settings', { user: ADMIN, body: { maxOpen: 0 } }));
  assert.equal(r.status, 400);

  r = await json(await call('PUT', '/api/admin/settings', { user: ADMIN, body: { maxOpen: 2, remindAfterMinutes: 15, brandName: 'R&A' } }));
  assert.equal(r.status, 200);
  assert.equal(r.body.values.maxOpen, 2);
  assert.equal(r.body.brandName, 'R&A');

  // Saving unchanged values records nothing new.
  await call('PUT', '/api/admin/settings', { user: ADMIN, body: { maxOpen: 2 } });

  const t = await json(await call('POST', '/api/admin/types', { user: ADMIN, body: { name: 'Support', user_ids: [ID.person] } }));
  assert.equal(t.status, 200);
  await call('PUT', `/api/admin/types/${t.body.type.id}`, { user: ADMIN, body: { description: 'General help' } });
  await call('POST', '/api/admin/blacklist', { user: ADMIN, body: { user_id: ID.guest, reason: 'Spam' } });

  const { body } = await json(await call('GET', '/api/admin/audit', { user: ADMIN }));
  const actions = body.entries.map((e) => e.action);
  assert.deepEqual(actions, ['blacklist.add', 'type.update', 'type.create', 'settings.update']);
  const s = body.entries.at(-1);
  assert.equal(s.actor_name, 'Admin');
  assert.deepEqual(s.detail.maxOpen, [1, 2]);
  assert.deepEqual(body.entries[1].detail, { description: [null, 'General help'] });
  assert.equal((await call('GET', '/api/admin/audit', { user: USER })).status, 403);
});

test('system info and backup download', async () => {
  const { status, body } = await json(await call('GET', '/api/admin/system', { user: ADMIN }));
  assert.equal(status, 200);
  assert.equal(body.discord.ping, 42);
  assert.ok(body.db.size > 0);
  assert.equal(body.backups.keep, 14);

  const res = await call('GET', '/api/admin/backup', { user: ADMIN });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-disposition'), /tickets-backup-.*\.db/);
  const buf = Buffer.from(await res.arrayBuffer());
  assert.equal(buf.subarray(0, 15).toString(), 'SQLite format 3', 'a real SQLite file');
  assert.equal((await call('GET', '/api/admin/backup', { user: USER })).status, 403);
});

test('daily backups are written once a day and rotated', async () => {
  const fs = require('fs');
  const path = require('path');
  const backup = require('../src/backup');
  fs.mkdirSync(backup.dir, { recursive: true });
  // Pretend there are older backups than we keep.
  for (let i = 1; i <= 15; i++) fs.writeFileSync(path.join(backup.dir, `tickets-2020-01-${String(i).padStart(2, '0')}.db`), 'x');
  const file = await backup.daily();
  assert.ok(fs.existsSync(file));
  const files = backup.status().files.map((f) => f.name);
  assert.equal(files.length, 14);
  assert.equal(files[0], path.basename(file), 'newest first');
  assert.ok(!files.includes('tickets-2020-01-01.db'), 'oldest removed');
  await backup.daily();
  assert.equal(backup.status().files.length, 14, 'no second backup the same day');
});

test('overview and CSV export', async () => {
  const { q } = require('../src/db');
  const now = Date.now();
  const id = Number(q.insertTicket.run({ guild_id: ID.guild, user_id: ID.opener, user_name: 'Opener', user_avatar: '', subject: '=HYPERLINK("x")', type_id: null, type_name: 'Support', answers: '[]', created_at: now - 3 * 3600e3 }).lastInsertRowid);
  q.setPriority.run('urgent', id);

  const { status, body } = await json(await call('GET', '/api/overview', { user: ADMIN }));
  assert.equal(status, 200);
  assert.ok(body.kpi.open >= 1);
  assert.ok(body.kpi.unanswered >= 1);
  assert.equal(body.attention[0].id, id, 'urgent and unanswered comes first');
  assert.equal(body.trend.length, 14);
  assert.equal(body.trend.at(-1) >= 0, true);
  assert.equal((await call('GET', '/api/overview', { user: USER })).status, 403, 'staff only');

  const res = await call('GET', '/api/analytics/export.csv?days=7', { user: ADMIN });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/csv/);
  assert.match(res.headers.get('content-disposition'), /tickets-.*-7d\.csv/);
  const csv = await res.text();
  assert.match(csv.split('\r\n')[0], /"Ticket","Type","Subject"/);
  assert.match(csv, /"'=HYPERLINK\(""x""\)"/, 'formulas are neutralised');
  assert.equal((await call('GET', '/api/analytics/export.csv', { user: USER })).status, 403);
});
