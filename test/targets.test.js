// [DMO change] Reply targets (src/targets.js), without Discord: the once-per-turn ping when a ticket is past its type's
// target, who gets pinged, the global reminder stepping aside, setting a target not pinging old tickets, and the
// desk's due sort, overdue filter, overview count and analytics columns over the signed HQ route.
const { ID } = require('./helpers');
process.env.ROSTER_SECRET = 'd'.repeat(40);
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const bot = require('../src/bot');
const types = require('../src/types');
const settings = require('../src/settings');
const access = require('../src/access');
const { q, addMessage } = require('../src/db');

const HOUR = 3600_000;
const sent = [];
const channel = { send: async (x) => { sent.push(x); return { id: String(Date.now()), createdTimestamp: Date.now() }; } };
bot.client.channels.fetch = async (id) => (id.startsWith('8000') ? channel : null);
bot.client.users.send = async () => {};
bot.client.guilds.cache.set(ID.guild, { id: ID.guild, name: 'Test', roles: { everyone: { id: ID.guild }, cache: new Map([[ID.modRole, {}]]) }, channels: { cache: new Map() }, members: { cache: new Map() } });

const appeals = types.createType({ name: 'Appeals', role_ids: [ID.modRole], user_ids: [ID.guest], reply_hours: 24 }).type;
const general = types.createType({ name: 'General', role_ids: [ID.modRole], user_ids: [] }).type;
let n = 0;
function openTicket(type, createdAt) {
  const channelId = String(800000000000009000n + BigInt(++n));
  const id = Number(q.insertTicket.run({ guild_id: ID.guild, user_id: ID.opener, user_name: 'Opener', user_avatar: '', subject: `Ticket ${n}`, type_id: type.id, type_name: type.name, answers: '[]', created_at: createdAt }).lastInsertRowid);
  q.setChannel.run(channelId, id);
  return id;
}
let mid = 0;
// A message as the bot stores it: staff replies also set the first response, like markFirstResponse.
function say(id, author, at, isStaff) {
  addMessage({ id: `m${++mid}`, ticket_id: id, author_id: author, author_name: 'X', author_avatar: '', content: 'hi', attachments: '[]', is_staff: isStaff ? 1 : 0, via_web: 0, created_at: at });
  if (isStaff && !q.getTicket.get(id).first_response_at) q.setFirstResponse.run(at, id);
}
const close = (...ids) => ids.forEach((id) => q.close.run({ id, closed_at: Date.now(), closed_by: 'test', closed_by_id: null, close_reason: null }));
const systemLines = (id) => q.messages.all(id).filter((m) => !m.author_id).map((m) => m.content);

test('past the target: pings the team once per turn, in plain words', async () => {
  const now = Date.now();
  const id = openTicket(appeals, now - 25 * HOUR);
  const fresh = openTicket(appeals, now - 2 * HOUR);
  sent.length = 0;
  assert.equal(await bot.sweepDue(now), 1, 'only the one past due');
  const m = sent[0];
  assert.equal(m.content, `<@&${ID.modRole}> <@${ID.guest}>`, 'unclaimed: the type’s roles and named people');
  assert.deepEqual(m.allowedMentions, { roles: [ID.modRole], users: [ID.guest] });
  const text = m.embeds[0].toJSON().description;
  assert.equal(text, '⏳ This ticket has been waiting **25 h** for a reply. Can someone pick it up?');
  assert.doesNotMatch(text, /overdue|target|24/i, 'the opener sees this: no target named');
  assert.ok(systemLines(id).includes('Past the 24 h reply target, the team reminded'));
  assert.ok(q.getTicket.get(id).due_reminded_at);
  assert.equal(await bot.sweepDue(now + 60_000), 0, 'once per turn');
  close(fresh);

  // Staff reply: the member's turn, nothing due. The member answers: a new turn, a new clock.
  say(id, ID.person, now, true);
  assert.equal(q.getTicket.get(id).due_reminded_at, null);
  assert.equal(await bot.sweepDue(now + 48 * HOUR), 0, 'the clock stops on the member’s turn');
  say(id, ID.opener, now + HOUR, false);
  assert.equal(await bot.sweepDue(now + 10 * HOUR), 0, 'not yet due on the new turn');
  assert.equal(await bot.sweepDue(now + 26 * HOUR), 1, 'due again on the new turn');
  close(id);
});

test('a claimed ticket pings the person who claimed it', async () => {
  const now = Date.now();
  const id = openTicket(appeals, now - 30 * HOUR);
  assert.equal(await bot.claimTicket(id, { id: ID.person, name: 'Person' }), true);
  sent.length = 0;
  assert.equal(await bot.sweepDue(now), 1);
  assert.equal(sent[0].content, `<@${ID.person}>`);
  assert.deepEqual(sent[0].allowedMentions, { roles: [], users: [ID.person] });
  assert.equal(sent[0].embeds[0].toJSON().description, '⏳ This ticket has been waiting **30 h** for a reply.');
  assert.ok(systemLines(id).includes('Past the 24 h reply target, Person reminded'));
  close(id);
});

test('types with a target skip the global unanswered reminder', async () => {
  const now = Date.now();
  settings.update({ remindAfterMinutes: 30 });
  const withTarget = openTicket(appeals, now - 45 * 60_000);
  const without = openTicket(general, now - 45 * 60_000);
  sent.length = 0;
  assert.equal(await bot.remindUnanswered(now), 1);
  assert.equal(q.getTicket.get(without).reminded_at, now);
  assert.equal(q.getTicket.get(withTarget).reminded_at, null);
  settings.update({ remindAfterMinutes: 0 });
  close(withTarget, without);
});

test('setting or changing a target doesn’t ping every old ticket at once', async () => {
  const now = Date.now();
  const old = openTicket(general, now - 50 * HOUR);
  const recent = openTicket(general, now - HOUR);
  assert.ok(types.updateType(general.id, { reply_hours: 12 }).type);
  assert.ok(q.getTicket.get(old).due_reminded_at, 'already past: counts as reminded');
  assert.equal(q.getTicket.get(recent).due_reminded_at, null);
  assert.equal(await bot.sweepDue(Date.now()), 0, 'no flood after saving');
  assert.equal(await bot.sweepDue(now + 12 * HOUR), 1, 'the recent one pings when it goes past');
  // Tightening the target marks again; removing it stops the pings.
  const third = openTicket(general, now - 5 * HOUR);
  types.updateType(general.id, { reply_hours: 4 });
  assert.ok(q.getTicket.get(third).due_reminded_at);
  types.updateType(general.id, { reply_hours: '' });
  assert.equal(types.updateType(general.id, {}).type.reply_hours, null);
  close(old, recent, third);
});

test('HQ: due sort, overdue filter, overview count and analytics within target', async () => {
  const stub = Object.assign(Object.create(bot), {
    isReady: () => true,
    getAccess: async (uid) => ({ ...access.NONE, roleIds: uid === ID.person ? [ID.modRole] : [], userId: uid }),
  });
  const web = require('../src/web')(stub);
  await new Promise((r) => web.once('listening', r));
  after(() => { web.closeAllConnections?.(); web.close(); });
  const base = `http://127.0.0.1:${web.address().port}`;
  const call = async (path, user) => {
    const u = JSON.stringify(user), ts = Math.floor(Date.now() / 1000);
    const hash = crypto.createHash('sha256').update('').digest('hex');
    const sig = crypto.createHmac('sha256', process.env.ROSTER_SECRET).update(`${ts}.GET.${path}.${hash}.${u}`).digest('hex');
    const r = await fetch(base + path, { headers: { 'X-Tickets-Timestamp': String(ts), 'X-Tickets-Signature': sig, 'X-HQ-User': u, 'X-Requested-With': 'fetch' } });
    return r.json();
  };
  const staff = { id: ID.person, name: 'Staff Person', avatar: '', admin: false, office: '' };
  const reports = types.createType({ name: 'Reports', role_ids: [ID.modRole], user_ids: [], reply_hours: 24 }).type;
  const now = Date.now();
  const late = openTicket(reports, now - 30 * HOUR);
  const soon = openTicket(reports, now - 20 * HOUR);
  const none = openTicket(general, now - 40 * HOUR);
  const answered = openTicket(reports, now - 2 * HOUR);
  say(answered, ID.person, now - HOUR, true);   // a quick first reply, now the member's turn
  const slow = openTicket(reports, now - 60 * HOUR);
  say(slow, ID.person, now - 20 * HOUR, true);  // first reply after 40 h

  const sorted = (await call('/api/tickets?sort=due', staff)).tickets.map((t) => t.id);
  assert.deepEqual(sorted.slice(0, 2), [late, soon], 'soonest due first');
  assert.ok(sorted.indexOf(none) > sorted.indexOf(soon) && sorted.indexOf(answered) > sorted.indexOf(soon), 'nothing due last');
  const list = (await call('/api/tickets?sort=due', staff)).tickets;
  assert.equal(list.find((t) => t.id === late).due_at, now - 30 * HOUR + 24 * HOUR);
  assert.equal(list.find((t) => t.id === answered).due_at, null);

  const overdue = (await call('/api/tickets?status=overdue', staff)).tickets.map((t) => t.id);
  assert.deepEqual(overdue, [late]);
  assert.deepEqual((await call('/api/tickets?status=overdue', { ...staff, id: ID.rando })).tickets, [], 'outside the team: nothing');

  const ov = await call('/api/overview', staff);
  assert.equal(ov.kpi.overdue, 1);

  const an = await call('/api/analytics?days=7', staff);
  const row = (name) => an.byType.find((r) => r.type_name === name);
  assert.equal(row('Reports').target_hours, 24);
  assert.equal(row('Reports').within_target, 0.5, 'one of two first replies came in time');
  assert.equal(row('General').target_hours, null);
  assert.equal(row('General').within_target, null);
  close(late, soon, none, answered, slow);
});
