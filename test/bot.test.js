// Bot behaviour without a Discord connection: slash commands, reminders, closing and channel names.
// Discord calls are replaced by small fakes that record what was sent.
const { ID } = require('./helpers');
const test = require('node:test');
const assert = require('node:assert/strict');
const { Events } = require('discord.js');
const bot = require('../src/bot');
const types = require('../src/types');
const settings = require('../src/settings');
const { q } = require('../src/db');

const sent = []; const perms = []; const logs = []; const dms = [];
const channel = {
  id: ID.channel,
  send: async (x) => { sent.push(x); return { id: String(Date.now()), createdTimestamp: Date.now() }; },
  delete: async () => {},
  setTopic: async () => {},
  edit: async () => {},
  permissionOverwrites: { edit: async (id, p) => perms.push(['edit', id, p]), delete: async (id) => perms.push(['del', id]) },
};
const logChannel = { send: async (x) => { logs.push(x); return {}; } };
// Every ticket channel (800…) is the same fake; the type's transcript channel is another.
bot.client.channels.fetch = async (id) => (id.startsWith('8000') ? channel : id === ID.logChannel ? logChannel : null);
bot.client.users.send = async (id, x) => { dms.push([id, x]); };

const user = (id, name = `user${id.slice(-2)}`) => ({ id, username: name, globalName: name, bot: false, displayAvatarURL: () => '' });

// Fire a slash command the way discord.js would, and resolve with the ephemeral reply.
function command(name, by, { roles = [], admin = false, opts = {} } = {}) {
  return new Promise((resolve) => {
    bot.client.emit(Events.InteractionCreate, {
      channelId: ID.channel, channel, commandName: name, user: user(by),
      member: { id: by, permissions: { has: () => admin }, roles: { cache: new Map(roles.map((r) => [r, {}])) } },
      isAutocomplete: () => false, isChatInputCommand: () => true,
      options: { getUser: (k) => opts[k], getBoolean: (k) => opts[k] ?? null, getString: (k) => opts[k] ?? null },
      reply: async (x) => resolve(x.content), deferReply: async () => {}, editReply: async (x) => resolve(x),
      followUp: async (x) => resolve(x.content),
    });
  });
}

const type = types.createType({ name: 'Command Audience', role_ids: [ID.modRole], user_ids: [ID.person], log_channel_id: ID.logChannel }).type;
let channels = 0; // channel IDs are unique per ticket; the first one is ID.channel
function openTicket(createdAt = Date.now()) {
  const channelId = String(800000000000000000n + BigInt(++channels));
  const id = Number(q.insertTicket.run({
    guild_id: ID.guild, user_id: ID.opener, user_name: 'Opener', user_avatar: '', subject: 'Help', type_id: type.id, type_name: type.name, answers: '[]', created_at: createdAt,
  }).lastInsertRowid);
  q.setChannel.run(channelId, id);
  bot.openByChannel.set(channelId, { id, userId: ID.opener, typeId: type.id });
  return id;
}

test('ticket commands: who may do what', async () => {
  const id = openTicket();
  assert.match(await command('claim', ID.rando), /Only staff/);
  assert.match(await command('claim', ID.opener), /Only staff/, 'the opener is not staff');

  assert.match(await command('claim', ID.person), /Claimed/, 'named people can claim');
  assert.equal(q.getTicket.get(id).claimed_by, ID.person);
  assert.match(await command('claim', ID.rando, { roles: [ID.modRole] }), /take_over/);
  assert.match(await command('claim', ID.rando, { roles: [ID.modRole], opts: { take_over: true } }), /took over/);
  assert.equal(q.getTicket.get(id).claimed_by, ID.rando);
  assert.match(await command('unclaim', ID.person), /Released/);
  assert.equal(q.getTicket.get(id).claimed_by, null);
  assert.match(await command('unclaim', ID.person), /isn't claimed/);

  assert.match(await command('add', ID.person, { opts: { user: user(ID.guest) } }), /Added/);
  assert.deepEqual(perms.at(-1).slice(0, 2), ['edit', ID.guest]);
  assert.match(await command('remove', ID.person, { opts: { user: user(ID.guest) } }), /Removed/);
  assert.deepEqual(perms.at(-1), ['del', ID.guest]);
  assert.match(await command('remove', ID.person, { opts: { user: user(ID.opener) } }), /opener can't be removed/);

  assert.match(await command('rename', ID.person, { opts: { subject: 'Urgent help' } }), /Renamed/);
  assert.equal(q.getTicket.get(id).subject, 'Urgent help');
  assert.match(await command('priority', ID.person, { opts: { level: 'high' } }), /high/);
  assert.equal(q.getTicket.get(id).priority, 'high');
  assert.match(await command('note', ID.person, { opts: { text: 'Checked the logs' } }), /Note saved/);
  assert.ok(q.messages.all(id).some((m) => m.is_note && m.content === 'Checked the logs'));

  bot.openByChannel.delete(ID.channel);
  assert.match(await command('add', ID.person, { opts: { user: user(ID.guest) } }), /inside an open ticket/);
  q.close.run({ id, closed_at: Date.now(), closed_by: 'test', closed_by_id: null, close_reason: null });
});

test('reminders: ping the team once about unanswered, unclaimed tickets', async () => {
  const now = Date.now();
  const id = openTicket(now - 45 * 60_000);
  assert.equal(await bot.remindUnanswered(now), 0, 'off by default');

  settings.update({ remindAfterMinutes: 30 });
  sent.length = 0;
  assert.equal(await bot.remindUnanswered(now), 1);
  assert.match(sent[0].content, new RegExp(`<@${ID.person}>`), 'named people are pinged');
  assert.match(sent[0].embeds[0].toJSON().description, /without a reply/);
  assert.equal(await bot.remindUnanswered(now), 0, 'only once');

  const fresh = openTicket(now - 5 * 60_000);
  assert.equal(await bot.remindUnanswered(now), 0, 'not yet due');
  settings.update({ remindAfterMinutes: 0 });
  for (const t of [id, fresh]) q.close.run({ id: t, closed_at: now, closed_by: 'test', closed_by_id: null, close_reason: null });
});

test('closing: transcript goes to the type\'s channel; DM transcript has no notes', async () => {
  settings.update({ closeDelaySeconds: 0, dmTranscript: true });
  const id = openTicket();
  bot.addNote(id, { id: ID.person, name: 'Person' }, 'SECRET-NOTE');
  logs.length = 0; dms.length = 0;
  assert.equal(await bot.closeTicket(id, { id: ID.person, name: 'Person' }, 'Resolved'), true);
  assert.equal(q.getTicket.get(id).status, 'closed');
  assert.equal(q.getTicket.get(id).close_reason, 'Resolved');

  assert.equal(logs.length, 1, 'posted to the type\'s transcript channel');
  const staffCopy = logs[0].files[0].attachment.toString();
  assert.match(staffCopy, /SECRET-NOTE/, 'staff transcript includes notes');

  assert.equal(dms[0][0], ID.opener);
  const userCopy = dms[0][1].files[0].attachment.toString();
  assert.doesNotMatch(userCopy, /SECRET-NOTE/, 'opener transcript never includes notes');
  assert.equal(dms[0][1].components[0].components.length, 5, 'rating buttons');

  assert.equal(await bot.closeTicket(id, { id: ID.person, name: 'Person' }), false, 'already closed');
  settings.update({ closeDelaySeconds: null, dmTranscript: null });
});

test('channel names follow the template', () => {
  assert.equal(bot.channelName({ name: 'Rank Appeals!' }, 7, 'Alex'), 'rank-appeals-0007');
  settings.update({ channelNameTemplate: '{user}-{number}' });
  assert.equal(bot.channelName({ name: 'Billing' }, 42, 'Alex.Smith'), 'alex-smith-0042');
  settings.update({ channelNameTemplate: '🎫 {type} {number}' });
  assert.equal(bot.channelName({ name: 'Billing' }, 3), 'billing-0003');
  settings.update({ channelNameTemplate: null });
});

test('a type name too long for a channel keeps its last word', () => {
  assert.equal(bot.channelName({ name: 'Middle Management Report' }, 25), 'mm-report-0025');
  assert.equal(bot.channelName({ name: 'Executive Management' }, 21), 'executive-management-0021', 'fits, so kept whole');
  assert.equal(bot.channelName({ name: 'Supercalifragilisticexpialidocious' }, 1), 'supercalifragilistic-0001', 'one long word is cut');
});
