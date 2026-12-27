// [DMO change] Known issue notices on panels (src/notice.js), without Discord: the amber embed above the panel, the admin
// route with its checks and audit entry, Discord refusing, editing a panel, the dropdown reset and the expiry sweep.
const { ID, sessionCookie } = require('./helpers');
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const { Events } = require('discord.js');
const bot = require('../src/bot');
const types = require('../src/types');
const access = require('../src/access');
const audit = require('../src/audit');
const notice = require('../src/notice');
const { q } = require('../src/db');

const HOUR = 3600_000;
const ADMIN = { id: ID.admin, name: 'Admin', avatar: '' };
const STAFF = { id: ID.person, name: 'Person', avatar: '' };

// One fake channel holding the posted panels. `fail` makes the next edits throw like Discord would.
let fail = null;
const edits = [];
const messages = new Map();
const channel = {
  id: '800000000000009001',
  send: async (x) => {
    const m = { id: `9${Date.now()}${messages.size}`, ...x, edit: async (e) => { if (fail) throw fail; edits.push(e); Object.assign(m, e); return m; } };
    messages.set(m.id, m); return m;
  },
  messages: { fetch: async (mid) => messages.get(mid) || Promise.reject(Object.assign(new Error('Unknown Message'), { code: 10008 })) },
};
bot.client.channels.fetch = async (id) => (id === channel.id ? channel : null);
bot.client.guilds.cache.set(ID.guild, { id: ID.guild, name: 'Test', roles: { everyone: { id: ID.guild }, cache: new Map() }, channels: { cache: new Map() }, members: { cache: new Map() } });

const type = types.createType({ name: 'Market', role_ids: [ID.modRole], user_ids: [] }).type;
const post = (mode = 'buttons') => bot.postPanel(channel.id, { title: 'Open a ticket', mode, type_ids: JSON.stringify([type.id]), show_list: 1 });
const titles = (x) => x.embeds.map((e) => e.data.title);

const stub = Object.assign(Object.create(bot), {
  isReady: () => true,
  getAccess: async (uid) => (uid === ID.admin ? { admin: true, all: true, roleIds: [], userId: uid } : { ...access.NONE, roleIds: [ID.modRole], userId: uid }),
});
let base;
const server = require('../src/web')(stub);
const ready = new Promise((r) => server.once('listening', () => { base = `http://127.0.0.1:${server.address().port}`; r(); }));
after(() => { server.closeAllConnections?.(); server.close(); });
async function setNotice(mid, body, { user = ADMIN, csrf = true } = {}) {
  await ready;
  const headers = { 'Content-Type': 'application/json', Cookie: sessionCookie(user) };
  if (csrf) headers['X-Requested-With'] = 'fetch';
  const res = await fetch(`${base}/api/admin/panels/${mid}/notice`, { method: 'POST', headers, body: JSON.stringify(body) });
  return { status: res.status, body: await res.json() };
}

test('no notice, or one that has run out: the panel is exactly as before', () => {
  const p = { title: 'T', type_ids: [type.id], mode: 'buttons', show_list: true };
  const plain = bot.buildPanel(p);
  assert.equal(plain.embeds.length, 1);
  assert.deepEqual(bot.buildPanel({ ...p, notice: 'Old', notice_until: Date.now() - 1 }), plain);
  assert.deepEqual(bot.buildPanel({ ...p, notice: null, notice_until: null }), plain);
  const shown = bot.buildPanel({ ...p, notice: 'Market purchases are delayed', notice_until: null });
  assert.deepEqual(titles(shown), ['Known issue', 'T'], 'above the panel');
  assert.equal(shown.embeds[0].data.color, 0xc9a227);
  assert.equal(shown.embeds[0].data.description, 'Market purchases are delayed');
  assert.equal(shown.embeds[0].data.footer, undefined);
  assert.deepEqual(shown.embeds[1], plain.embeds[0]);
  assert.deepEqual(shown.components, plain.components);
});

test('validation: length, future and at most 60 days', () => {
  const now = Date.now();
  assert.deepEqual(notice.validate({ text: '  ' }), { notice: null, until: null });
  assert.deepEqual(notice.validate({ text: ' Delayed ', until: null }), { notice: 'Delayed', until: null });
  assert.match(notice.validate({ text: 'x'.repeat(301) }).error, /300 characters/);
  assert.equal(notice.validate({ text: 'x'.repeat(300) }).notice.length, 300);
  assert.match(notice.validate({ text: 'x', until: now - 1000 }, now).error, /future/);
  assert.match(notice.validate({ text: 'x', until: 'soon' }, now).error, /future/);
  assert.match(notice.validate({ text: 'x', until: now + 61 * 24 * HOUR }, now).error, /60 days/);
  assert.equal(notice.validate({ text: 'x', until: now + 60 * 24 * HOUR }, now).until, now + 60 * 24 * HOUR);
});

test('admin route puts it up, re-renders without pinging, logs it and takes it down', async () => {
  const panel = await post();
  const mid = panel.message_id;
  assert.equal((await setNotice(mid, { text: 'x' }, { csrf: false })).status, 403, 'csrf');
  assert.equal((await setNotice(mid, { text: 'x' }, { user: STAFF })).status, 403, 'admins only');
  assert.equal((await setNotice('123', { text: 'x' })).status, 404);
  assert.equal((await setNotice(mid, { text: 'x'.repeat(301) })).status, 400);
  assert.equal(edits.length, 0, 'nothing sent for refused changes');

  const until = Date.now() + 6 * HOUR;
  const r = await setNotice(mid, { text: 'Market purchases are delayed @everyone', until });
  assert.equal(r.status, 200);
  assert.equal(r.body.panel.notice, 'Market purchases are delayed @everyone');
  assert.equal(r.body.panel.notice_until, until);
  const e = edits.at(-1);
  assert.deepEqual(titles(e), ['Known issue', 'Open a ticket']);
  assert.deepEqual(e.allowedMentions, { parse: [] });
  const listed = bot.listPanels().find((p) => p.message_id === mid);
  assert.ok('notice' in listed && 'notice_until' in listed, '/api/admin/panels carries both');
  const entry = audit.list().find((x) => x.action === 'panel.notice');
  assert.equal(entry.target, 'Open a ticket');
  assert.deepEqual(entry.detail, { notice: 'Market purchases are delayed @everyone', until });

  const off = await setNotice(mid, { text: '' });
  assert.equal(off.status, 200);
  assert.equal(off.body.panel.notice, null);
  assert.deepEqual(titles(edits.at(-1)), ['Open a ticket']);
  assert.deepEqual(audit.list()[0].detail, { notice: null });
});

test('Discord refusing is said in words and the stored notice stays as it was', async () => {
  const { message_id: mid } = await post();
  await setNotice(mid, { text: 'First' });
  fail = Object.assign(new Error('Missing Permissions'), { code: 50013 });
  const r = await setNotice(mid, { text: 'Second' });
  fail = null;
  assert.equal(r.status, 502);
  assert.equal(r.body.error, 'The bot can’t edit messages in the panel’s channel');
  assert.equal(q.getPanel.get(mid).notice, 'First');
  messages.delete(mid);
  const gone = await setNotice(mid, { text: 'Third' });
  assert.equal(gone.body.error, 'The panel’s message is gone from Discord');
  assert.equal(q.getPanel.get(mid).notice, 'First');
});

test('editing the panel’s other settings keeps the notice', async () => {
  const { message_id: mid } = await post();
  await setNotice(mid, { text: 'Delayed' });
  const p = await bot.updatePanel(mid, { title: 'New title', description: null, mode: 'select', type_ids: JSON.stringify([type.id]), placeholder: null, color: null, footer: null, show_list: 0 });
  assert.equal(p.notice, 'Delayed');
  assert.deepEqual(titles(edits.at(-1)), ['Known issue', 'New title']);
});

test('picking from the dropdown re-renders the panel with the notice still on', async () => {
  const { message_id: mid } = await post('select');
  await setNotice(mid, { text: 'Delayed' });
  const msg = messages.get(mid);
  const before = edits.length;
  await new Promise((resolve) => {
    bot.client.emit(Events.InteractionCreate, {
      customId: 'ticket:select', values: [String(type.id)], message: msg, guildId: ID.guild, channelId: channel.id,
      user: { id: ID.opener, username: 'opener', globalName: 'Opener', bot: false, displayAvatarURL: () => '' },
      isAutocomplete: () => false, isChatInputCommand: () => false, isStringSelectMenu: () => true, isButton: () => false, isModalSubmit: () => false,
      showModal: async () => { setImmediate(resolve); }, reply: async () => { setImmediate(resolve); },
    });
  });
  assert.equal(edits.length, before + 1, 'the dropdown was reset');
  assert.deepEqual(titles(edits.at(-1)), ['Known issue', 'Open a ticket']);
});

test('the sweep takes down expired notices once, and retries when Discord fails', async () => {
  const { message_id: mid } = await post();
  await setNotice(mid, { text: 'Soon over', until: Date.now() + 1000 });
  const { message_id: keep } = await post();
  await setNotice(keep, { text: 'Stays' });
  const later = Date.now() + 2000;
  fail = new Error('Service Unavailable');
  await bot.sweepNotices(later);
  fail = null;
  assert.equal(q.getPanel.get(mid).notice, 'Soon over', 'kept for next minute');
  const before = edits.length;
  await bot.sweepNotices(later);
  assert.equal(edits.length, before + 1, 'one re-render');
  assert.deepEqual(titles(edits.at(-1)), ['Open a ticket']);
  assert.equal(q.getPanel.get(mid).notice, null);
  assert.equal(q.getPanel.get(mid).notice_until, null);
  assert.equal(q.getPanel.get(keep).notice, 'Stays', 'by hand stays');
  await bot.sweepNotices(later);
  assert.equal(edits.length, before + 1, 'nothing more to do');
});
