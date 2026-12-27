// [DMO change] Stages (src/stages.js), without Discord: what the member is told, going back, the same stage again,
// a failed post, moving type, reopening, the closing DM, /stage, and the signed HQ route with its ?stage= filter.
const { ID } = require('./helpers');
process.env.ROSTER_SECRET = 's'.repeat(40);
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { Events } = require('discord.js');
const bot = require('../src/bot');
const types = require('../src/types');
const settings = require('../src/settings');
const access = require('../src/access');
const { q } = require('../src/db');

const STAFF = { id: ID.person, name: 'Person', avatar: '' };
const sent = [], dms = [];
let failNext = false;
const fakeChannel = (id) => ({
  id, parentId: null,
  send: async (x) => {
    if (failNext) { failNext = false; throw new Error('Missing Permissions'); }
    sent.push(x); return { id: `9${Date.now()}${sent.length}`, createdTimestamp: Date.now(), attachments: new Map(), content: x.content || '' };
  },
  delete: async () => {}, edit: async () => {}, setTopic: async () => {},
  permissionOverwrites: { cache: new Map(), edit: async () => {}, delete: async () => {} },
});
const channels = new Map();
bot.client.channels.fetch = async (id) => channels.get(id) || null;
bot.client.users.send = async (uid, x) => { dms.push([uid, x]); };
bot.client.guilds.cache.set(ID.guild, { id: ID.guild, name: 'Test', roles: { everyone: { id: ID.guild }, cache: new Map() }, channels: { cache: new Map() }, members: { cache: new Map() } });

const appeals = types.createType({ name: 'Appeals', role_ids: [ID.modRole], user_ids: [], stages: true }).type;
const general = types.createType({ name: 'General', role_ids: [ID.modRole], user_ids: [] }).type;
let n = 0;
function openTicket(type = appeals) {
  const channelId = String(800000000000009000n + BigInt(++n));
  channels.set(channelId, fakeChannel(channelId));
  const id = Number(q.insertTicket.run({ guild_id: ID.guild, user_id: ID.opener, user_name: 'Opener', user_avatar: '', subject: 'Appeal', type_id: type.id, type_name: type.name, answers: '[]', created_at: Date.now() }).lastInsertRowid);
  q.setChannel.run(channelId, id);
  bot.openByChannel.set(channelId, { id, userId: ID.opener, typeId: type.id });
  return { id, channelId };
}
const systemLines = (id) => q.messages.all(id).filter((m) => !m.author_id).map((m) => m.content);

test('types keep the stages switch', () => {
  assert.equal(appeals.stages, true);
  assert.equal(general.stages, false);
});

test('each stage tells the member in one plain line; only Decided pings', async () => {
  const { id } = openTicket();
  assert.equal(await bot.setStage(id, STAFF, 'review', 'HQ'), true);
  assert.equal(sent.at(-1).content, 'This is under review now.\n-# Person · staff, from HQ');
  assert.deepEqual(sent.at(-1).allowedMentions, { parse: [] });
  assert.equal(q.getTicket.get(id).stage, 'review');
  assert.ok(q.getTicket.get(id).stage_at);
  assert.ok(systemLines(id).includes('Person set the stage to under review'));

  assert.equal(await bot.setStage(id, STAFF, 'decision', 'HQ'), true);
  assert.match(sent.at(-1).content, /^This is awaiting a decision now\./);
  assert.equal(await bot.setStage(id, STAFF, 'decided', 'HQ'), true);
  assert.match(sent.at(-1).content, new RegExp(`^<@${ID.opener}> A decision has been made on this\\.`));
  assert.deepEqual(sent.at(-1).allowedMentions, { users: [ID.opener] });
});

test('going back says so; the same stage again does nothing', async () => {
  const { id } = openTicket();
  await bot.setStage(id, STAFF, 'decision', 'HQ');
  assert.equal(await bot.setStage(id, STAFF, 'review', 'HQ'), true);
  assert.match(sent.at(-1).content, /^This is back under review\./);
  assert.ok(systemLines(id).includes('Person moved it back to under review'));
  const count = sent.length, lines = systemLines(id).length;
  assert.equal(await bot.setStage(id, STAFF, 'review', 'HQ'), true);
  assert.equal(sent.length, count, 'nothing posted');
  assert.equal(systemLines(id).length, lines, 'nothing logged');
  assert.equal(await bot.setStage(id, STAFF, 'received', 'HQ'), true);
  assert.match(sent.at(-1).content, /^This has gone back to received for now\./);
  const fresh = openTicket();
  const before = sent.length;
  assert.equal(await bot.setStage(fresh.id, STAFF, 'received', 'HQ'), true, 'NULL is received already');
  assert.equal(sent.length, before);
});

test('refusals: no stages on the type, unknown stage, closed ticket, failed post', async () => {
  const plain = openTicket(general);
  assert.match(await bot.setStage(plain.id, STAFF, 'review'), /doesn’t use stages/);
  const { id } = openTicket();
  assert.match(await bot.setStage(id, STAFF, 'done'), /four stages/);
  failNext = true;
  const r = await bot.setStage(id, STAFF, 'review');
  assert.match(r, /Couldn’t post in the ticket, so the stage wasn’t changed and the member hasn’t been told: Missing Permissions/);
  assert.equal(q.getTicket.get(id).stage, null, 'unchanged when the post failed');
  channels.delete(q.getTicket.get(id).channel_id);
  assert.match(await bot.setStage(id, STAFF, 'review'), /channel is missing/);
  q.close.run({ id, closed_at: Date.now(), closed_by: 'test', closed_by_id: null, close_reason: null });
  assert.match(await bot.setStage(id, STAFF, 'review'), /closed/);
});

test('moving type starts over; reopening a decided ticket puts it back under review', async () => {
  settings.update({ closeDelaySeconds: 30, ratings: false, dmOnClose: true, dmTranscript: false });
  const { id } = openTicket();
  await bot.setStage(id, STAFF, 'decision');
  assert.equal(await bot.transferTicket(id, STAFF, general.id), true);
  assert.equal(q.getTicket.get(id).stage, null);
  assert.equal(q.getTicket.get(id).stage_at, null);
  assert.equal(await bot.transferTicket(id, STAFF, appeals.id), true);
  assert.equal(q.getTicket.get(id).stage, null, 'starts at received');
  assert.ok(q.getTicket.get(id).stage_at);

  await bot.setStage(id, STAFF, 'decided');
  dms.length = 0;
  await bot.closeTicket(id, STAFF, 'Done');
  const fields = dms[0][1].embeds[0].toJSON().fields;
  assert.deepEqual(fields.find((f) => f.name === 'Stage reached'), { name: 'Stage reached', value: 'Decided', inline: true });
  assert.equal(await bot.reopenTicket(id, STAFF), true);
  assert.equal(q.getTicket.get(id).stage, 'review');
  assert.ok(systemLines(id).includes('Back under review after the reopen'));
  dms.length = 0;
  await bot.closeTicket(id, STAFF);

  const plain = openTicket(general);
  await bot.closeTicket(plain.id, STAFF);
  assert.ok(!dms.at(-1)[1].embeds[0].toJSON().fields.some((f) => f.name === 'Stage reached'), 'no stage on types without');
  settings.update({ closeDelaySeconds: null, ratings: null, dmOnClose: null, dmTranscript: null });
});

test('/stage: staff only, plain answer on types without stages', async () => {
  const command = (channelId, by, stage, roles = []) => new Promise((resolve) => {
    bot.client.emit(Events.InteractionCreate, {
      channelId, channel: channels.get(channelId), commandName: 'stage',
      user: { id: by, username: 'u', globalName: 'Slash Person', bot: false, displayAvatarURL: () => '' },
      member: { id: by, permissions: { has: () => false }, roles: { cache: new Map(roles.map((r) => [r, {}])) } },
      isAutocomplete: () => false, isChatInputCommand: () => true,
      options: { getString: (k) => (k === 'stage' ? stage : null), getBoolean: () => null, getUser: () => null },
      reply: async (x) => resolve(x.content), deferReply: async () => {}, editReply: async (x) => resolve(x),
    });
  });
  const { id, channelId } = openTicket();
  assert.match(await command(channelId, ID.rando, 'review'), /Only staff/);
  assert.match(await command(channelId, ID.rando, 'review', [ID.modRole]), /Stage set to under review\. The member has been told\./);
  assert.equal(sent.at(-1).content, 'This is under review now.\n-# Slash Person · staff');
  assert.equal(q.getTicket.get(id).stage, 'review');
  assert.match(await command(channelId, ID.rando, 'review', [ID.modRole]), /already at under review/);
  const plain = openTicket(general);
  assert.match(await command(plain.channelId, ID.rando, 'review', [ID.modRole]), /This ticket type doesn’t use stages\./);
});

test('HQ: the route sets it, tickets carry stage, and ?stage= filters', async () => {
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
  const fresh = openTicket(), moved = openTicket(), plain = openTicket(general);
  let r = await call('POST', `/api/tickets/${moved.id}/stage`, { stage: 'decision' }, staff);
  assert.equal(r.status, 200);
  assert.match(sent.at(-1).content, /-# Staff Person · staff, from HQ$/);
  assert.equal((await (await call('GET', `/api/tickets/${moved.id}`, null, staff)).json()).ticket.stage, 'decision');
  assert.equal((await (await call('GET', `/api/tickets/${fresh.id}`, null, staff)).json()).ticket.stage, 'received');
  assert.equal((await (await call('GET', `/api/tickets/${plain.id}`, null, staff)).json()).ticket.stage, null);
  r = await call('POST', `/api/tickets/${plain.id}/stage`, { stage: 'review' }, staff);
  assert.equal(r.status, 400);
  assert.match((await r.json()).error, /doesn’t use stages/);
  r = await call('POST', `/api/tickets/${moved.id}/stage`, { stage: 'review' }, { ...staff, id: ID.rando });
  assert.equal(r.status, 404, 'not on their desk');

  const ids = async (stage) => (await (await call('GET', `/api/tickets?status=open&limit=100&stage=${stage}`, null, staff)).json()).tickets.map((t) => t.id);
  const received = await ids('received');
  assert.ok(received.includes(fresh.id), 'NULL counts as received');
  assert.ok(!received.includes(plain.id), 'types without stages never match');
  assert.ok(!received.includes(moved.id));
  assert.ok((await ids('decision')).includes(moved.id));
  assert.ok((await ids('nonsense')).includes(plain.id), 'an unknown stage is no filter');
  types.updateType(appeals.id, { ...appeals, stages: false });
  assert.ok(!(await ids('decision')).includes(moved.id), 'switched off: no longer matches');
  types.updateType(appeals.id, { ...appeals, stages: true });
});

test('whoever opened the ticket can’t set its stage', async () => {
  const { id } = openTicket();
  assert.match(await bot.setStage(id, { id: ID.opener, name: 'Opener' }, 'decided', 'HQ'), /someone else on the team/);
  assert.equal(q.getTicket.get(id).stage, null);
});
