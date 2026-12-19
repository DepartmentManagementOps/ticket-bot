// [DMO change] Close requests (src/closerequest.js), without Discord: staff ask, the opener answers with the buttons,
// staff withdraw, and closing or reopening clears it. Plus the signed HQ route that asks.
const { ID } = require('./helpers');
process.env.ROSTER_SECRET = 'c'.repeat(40);
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const bot = require('../src/bot');
const types = require('../src/types');
const settings = require('../src/settings');
const access = require('../src/access');
const { q } = require('../src/db');

const STAFF = { id: ID.person, name: 'Person', avatar: '' };
const OPENER = { id: ID.opener, name: 'Opener', avatar: '' };
const sent = [], edits = [];
const messages = new Map();
const fakeChannel = (id) => ({
  id, parentId: null,
  send: async (x) => {
    const m = { id: `9${Date.now()}${sent.length}`, createdTimestamp: Date.now(), attachments: new Map(), content: x.content || '', edit: async (e) => { edits.push(e); Object.assign(m, e); return m; } };
    sent.push(x); messages.set(m.id, m); return m;
  },
  messages: { fetch: async (mid) => messages.get(mid) || Promise.reject(new Error('Unknown message')) },
  delete: async () => {},
  permissionOverwrites: { cache: new Map(), edit: async () => {}, delete: async () => {} },
});
const channels = new Map();
bot.client.channels.fetch = async (id) => channels.get(id) || null;
bot.client.users.send = async () => {};
bot.client.guilds.cache.set(ID.guild, { id: ID.guild, name: 'Test', roles: { everyone: { id: ID.guild }, cache: new Map() }, channels: { cache: new Map() }, members: { cache: new Map() } });

const type = types.createType({ name: 'Close Requests', role_ids: [ID.modRole], user_ids: [] }).type;
let n = 0;
function openTicket() {
  const channelId = String(800000000000007000n + BigInt(++n));
  channels.set(channelId, fakeChannel(channelId));
  const id = Number(q.insertTicket.run({ guild_id: ID.guild, user_id: ID.opener, user_name: 'Opener', user_avatar: '', subject: 'Help', type_id: type.id, type_name: type.name, answers: '[]', created_at: Date.now() }).lastInsertRowid);
  q.setChannel.run(channelId, id);
  bot.openByChannel.set(channelId, { id, userId: ID.opener, typeId: type.id });
  return { id, channelId };
}
// A button press, as discord.js hands it over.
function press(customId, userId, message) {
  const out = {};
  return {
    out, customId, user: { id: userId }, message,
    reply: async (x) => { out.reply = x; }, update: async (x) => { out.update = x; Object.assign(message, x); },
  };
}
const systemLines = (id) => q.messages.all(id).filter((m) => !m.author_id).map((m) => m.content);

test('asking posts the question with Close ticket and Keep open, pinging the opener', async () => {
  settings.update({ closeDelaySeconds: 30, ratings: false, dmOnClose: false });
  const { id } = openTicket();
  assert.equal(await bot.askToClose(id, STAFF, 'HQ'), true);
  const m = sent.at(-1);
  assert.match(m.content, new RegExp(`^<@${ID.opener}> Is this sorted\\?`));
  assert.match(m.content, /-# Person · staff, asking from HQ$/);
  assert.deepEqual(m.allowedMentions, { users: [ID.opener] });
  const ids = m.components[0].components.map((b) => b.data.custom_id);
  assert.deepEqual(ids, [`ticket:cr:close:${id}`, `ticket:cr:keep:${id}`]);
  const t = q.getTicket.get(id);
  assert.ok(t.close_requested_at);
  assert.equal(t.close_requested_by, 'Person');
  assert.ok(systemLines(id).some((x) => /Person asked Opener if it’s sorted/.test(x)));
  assert.match(await bot.askToClose(id, STAFF), /already been asked/, 'once at a time');
});

test('only the opener can answer; Close ticket closes it', async () => {
  const { id } = openTicket();
  await bot.askToClose(id, STAFF);
  const msg = messages.get(q.getTicket.get(id).close_request_msg);
  const other = press(`ticket:cr:close:${id}`, ID.person, msg);
  await bot.closeRequestButton(other, STAFF);
  assert.match(other.out.reply.content, /Only Opener can answer this/);
  assert.equal(q.getTicket.get(id).status, 'open');
  const p = press(`ticket:cr:close:${id}`, ID.opener, msg);
  await bot.closeRequestButton(p, OPENER);
  assert.deepEqual(p.out.update.components, []);
  assert.match(p.out.update.content, /-# Opener closed it\.$/);
  const t = q.getTicket.get(id);
  assert.equal(t.status, 'closed');
  assert.equal(t.close_reason, 'The opener confirmed it’s sorted');
  assert.equal(t.close_requested_at, null);
  // A second press on the old message does nothing.
  const again = press(`ticket:cr:close:${id}`, ID.opener, msg);
  await bot.closeRequestButton(again, OPENER);
  assert.match(again.out.reply.content, /already been answered/);
});

test('Keep open clears the question and leaves the ticket open', async () => {
  const { id } = openTicket();
  await bot.askToClose(id, STAFF);
  const msg = messages.get(q.getTicket.get(id).close_request_msg);
  const p = press(`ticket:cr:keep:${id}`, ID.opener, msg);
  await bot.closeRequestButton(p, OPENER);
  assert.match(p.out.update.content, /-# Opener kept it open\.$/);
  const t = q.getTicket.get(id);
  assert.equal(t.status, 'open');
  assert.equal(t.close_requested_at, null);
  assert.ok(systemLines(id).includes('Opener kept the ticket open'));
  assert.equal(await bot.askToClose(id, STAFF), true, 'can be asked again');
});

test('withdrawing takes the buttons off; closing and reopening clear it', async () => {
  const { id } = openTicket();
  assert.match(await bot.withdrawCloseRequest(id, STAFF), /no question waiting/);
  await bot.askToClose(id, STAFF);
  assert.equal(await bot.withdrawCloseRequest(id, STAFF), true);
  assert.deepEqual(edits.at(-1).components, []);
  assert.match(edits.at(-1).content, /-# Person withdrew this\.$/);
  assert.equal(q.getTicket.get(id).close_requested_at, null);
  await bot.askToClose(id, STAFF);
  await bot.closeTicket(id, STAFF, 'Done');
  assert.equal(q.getTicket.get(id).close_requested_at, null, 'cleared on close');
  assert.equal(await bot.reopenTicket(id, STAFF), true);
  assert.equal(q.getTicket.get(id).close_requested_at, null);
  await bot.closeTicket(id, STAFF);
  assert.match(await bot.askToClose(id, STAFF), /closed/, 'not on a closed ticket');
});

test('HQ asks through the signed route; the ticket shows the question', async () => {
  const stub = Object.assign(Object.create(bot), {
    isReady: () => true,
    getAccess: async (uid) => ({ ...access.NONE, roleIds: uid === ID.person ? [ID.modRole] : [], userId: uid }),
  });
  const web = require('../src/web')(stub);
  await new Promise((r) => web.once('listening', r));
  after(() => { web.closeAllConnections?.(); web.close(); });
  const base = `http://127.0.0.1:${web.address().port}`;
  const call = (method, path, body, user) => {
    const text = body ? JSON.stringify(body) : '', u = JSON.stringify(user), ts = Math.floor(Date.now() / 1000);
    const hash = crypto.createHash('sha256').update(text).digest('hex');
    const sig = crypto.createHmac('sha256', process.env.ROSTER_SECRET).update(`${ts}.${method}.${path}.${hash}.${u}`).digest('hex');
    return fetch(base + path, { method, body: text || undefined, headers: { 'X-Tickets-Timestamp': String(ts), 'X-Tickets-Signature': sig, 'X-HQ-User': u, 'X-Requested-With': 'fetch', ...(text ? { 'Content-Type': 'application/json' } : {}) } });
  };
  const staff = { id: ID.person, name: 'Staff Person', avatar: '', admin: false, office: '' };
  const { id } = openTicket();
  const before = await (await call('GET', `/api/tickets/${id}`, null, staff)).json();
  assert.ok('close_requested_at' in before.ticket, 'HQ can tell the bot has close requests');
  assert.equal(before.ticket.close_requested_at, null);
  let r = await call('POST', `/api/tickets/${id}/close-request`, {}, staff);
  assert.equal(r.status, 200);
  assert.match(sent.at(-1).content, /asking from HQ$/);
  const after1 = await (await call('GET', `/api/tickets/${id}`, null, staff)).json();
  assert.equal(after1.ticket.close_requested_by, 'Staff Person');
  r = await call('POST', `/api/tickets/${id}/close-request`, {}, staff);
  assert.equal(r.status, 400);
  r = await call('POST', `/api/tickets/${id}/close-request`, { cancel: true }, staff);
  assert.equal(r.status, 200);
  // Someone outside the type's team can't.
  r = await call('POST', `/api/tickets/${id}/close-request`, {}, { ...staff, id: ID.rando });
  assert.equal(r.status, 404);
  settings.update({ closeDelaySeconds: null, ratings: null, dmOnClose: null });
});
