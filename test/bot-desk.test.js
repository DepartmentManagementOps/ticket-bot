// Bot side of the HQ desk additions, without Discord: reopening (the same channel within the close delay, else a new
// one), people added by hand, assigning, files with web replies, and tags.
const { ID } = require('./helpers');
const test = require('node:test');
const assert = require('node:assert/strict');
const bot = require('../src/bot');
const types = require('../src/types');
const settings = require('../src/settings');
const tags = require('../src/tags');
const { q } = require('../src/db');

const STAFF = { id: ID.person, name: 'Person', avatar: '' };
const sent = [], perms = [], created = [];
let deleted = 0;
const fakeChannel = (id) => ({
  id, parentId: null,
  send: async (x) => { sent.push(x); return { id: `m${Date.now()}${Math.random()}`, createdTimestamp: Date.now(), attachments: new Map((x.files || []).map((f, i) => [String(i), { url: `https://cdn.test/${f.name}`, name: f.name, contentType: 'image/png', size: f.attachment.length }])) }; },
  delete: async () => { deleted++; },
  permissionOverwrites: {
    cache: new Map([[ID.opener, { id: ID.opener, type: 1 }], ['600000000000000777', { id: '600000000000000777', type: 1 }], [ID.modRole, { id: ID.modRole, type: 0 }]]),
    edit: async (id, p) => perms.push(['edit', id, p]), delete: async (id) => perms.push(['del', id]),
  },
});
const channels = new Map();
bot.client.channels.fetch = async (id) => channels.get(id) || null;
bot.client.users.fetch = async (id) => ({ id, username: `u${id.slice(-3)}`, globalName: `User ${id.slice(-3)}`, bot: false, displayAvatarURL: () => '' });
bot.client.users.send = async () => {};
const guild = {
  id: ID.guild, name: 'Test',
  roles: { everyone: { id: ID.guild }, cache: new Map([[ID.modRole, { id: ID.modRole, members: new Map([['600000000000000555', { id: '600000000000000555', displayName: 'Mod Five', user: { bot: false } }]]) }]]) },
  channels: { cache: new Map(), create: async (o) => { const c = fakeChannel(`8100000000000000${String(created.length).padStart(2, '0')}`); channels.set(c.id, c); created.push(o); return c; } },
  members: { cache: new Map() },
};
bot.client.guilds.cache.set(ID.guild, guild);

const type = types.createType({ name: 'Desk Audience', role_ids: [ID.modRole], user_ids: [] }).type;
let n = 0;
function openTicket() {
  const channelId = String(800000000000009000n + BigInt(++n));
  channels.set(channelId, fakeChannel(channelId));
  const id = Number(q.insertTicket.run({ guild_id: ID.guild, user_id: ID.opener, user_name: 'Opener', user_avatar: '', subject: 'Help', type_id: type.id, type_name: type.name, answers: '[]', created_at: Date.now() }).lastInsertRowid);
  q.setChannel.run(channelId, id);
  bot.openByChannel.set(channelId, { id, userId: ID.opener, typeId: type.id });
  return { id, channelId };
}

test('reopen within the close delay keeps the channel', async () => {
  settings.update({ closeDelaySeconds: 30, ratings: false, dmOnClose: false });
  const { id, channelId } = openTicket();
  await bot.closeTicket(id, STAFF, 'Done');
  assert.equal(await bot.reopenTicket(id, STAFF), true);
  const t = q.getTicket.get(id);
  assert.equal(t.status, 'open');
  assert.equal(t.channel_id, channelId, 'same channel');
  assert.equal(created.length, 0);
  assert.ok(bot.openByChannel.has(channelId));
  assert.match(sent.at(-1).embeds[0].data.description, /reopened this ticket/);
  assert.equal(await bot.reopenTicket(id, STAFF), false, 'already open');
  // It can close again, and the channel goes after the delay.
  assert.equal(await bot.closeTicket(id, STAFF), true);
});

test('reopen after the channel is gone makes a new one with the opener and the team', async () => {
  settings.update({ closeDelaySeconds: 0 });
  const { id } = openTicket();
  await bot.closeTicket(id, STAFF);
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(await bot.reopenTicket(id, STAFF), true);
  assert.equal(created.length, 1);
  const ids = created[0].permissionOverwrites.map((o) => o.id);
  assert.ok(ids.includes(ID.opener) && ids.includes(ID.modRole));
  // Each says whether it's a member or a role, so discord.js takes an opener it hasn't seen since a restart.
  const { OverwriteType } = require('discord.js');
  const of = (x) => created[0].permissionOverwrites.find((o) => o.id === x).type;
  assert.equal(of(ID.opener), OverwriteType.Member);
  assert.equal(of(ID.modRole), OverwriteType.Role);
  const t = q.getTicket.get(id);
  assert.equal(t.channel_id, '810000000000000000');
  assert.equal(sent.at(-1).content, `<@${ID.opener}>`, 'the opener is pinged');
  settings.update({ closeDelaySeconds: null, ratings: null, dmOnClose: null });
});

test('reopen says why when Discord won’t make the channel', async () => {
  settings.update({ closeDelaySeconds: 0 });
  const { id } = openTicket();
  await bot.closeTicket(id, STAFF);
  await new Promise((r) => setTimeout(r, 5));
  const make = guild.channels.create;
  guild.channels.create = async () => { throw new Error('Missing Permissions'); };
  assert.equal(await bot.reopenTicket(id, STAFF), 'The bot is missing Manage Channels or Manage Roles (or can’t see the ticket category)');
  assert.equal(q.getTicket.get(id).status, 'closed', 'still closed');
  guild.channels.create = make;
  assert.equal(await bot.reopenTicket(id, STAFF), true, 'works once it can');
  settings.update({ closeDelaySeconds: null });
});

test('people added by hand, adding and removing', async () => {
  const { id } = openTicket();
  assert.deepEqual((await bot.ticketPeople(id)).map((p) => p.id), ['600000000000000777'], 'not the opener, not roles');
  assert.equal(await bot.setPerson(id, STAFF, '600000000000000888', true), true);
  assert.deepEqual(perms.at(-1).slice(0, 2), ['edit', '600000000000000888']);
  assert.match(await bot.setPerson(id, STAFF, ID.opener, false), /opener/);
});

test('assign: the team, and the claim is theirs', async () => {
  const { id } = openTicket();
  const team = await bot.ticketHandlers(id);
  assert.deepEqual(team.map((x) => x.name), ['Mod Five']);
  assert.equal(await bot.assignTicket(id, STAFF, team[0]), true);
  const t = q.getTicket.get(id);
  assert.equal(t.claimed_by, '600000000000000555');
  assert.equal(t.claimed_by_name, 'Mod Five');
  assert.equal(sent.at(-1).content, '<@600000000000000555>');
});

test('web replies carry files', async () => {
  const { id } = openTicket();
  const row = await bot.sendFromWeb(id, STAFF, '', [{ name: 'shot.png', data: Buffer.from('png') }]);
  assert.equal(sent.at(-1).files[0].name, 'shot.png');
  assert.equal(sent.at(-1).content, '-# Person · staff, replying from the website', 'a file alone: just the line saying who sent it');
  assert.equal(sent.at(-1).embeds, undefined, 'plain text, not a card');
  assert.deepEqual(JSON.parse(row.attachments).map((a) => a.name), ['shot.png']);
});

test('web replies are plain text with who wrote them under it', async () => {
  const { id } = openTicket();
  await bot.sendFromWeb(id, { id: ID.person, name: 'Pen*tagon', avatar: '' }, 'Hello there', [], 'HQ');
  assert.equal(sent.at(-1).content, 'Hello there\n-# Pentagon · staff, replying from HQ');
});

test('tags on a ticket are logged as a system line', async () => {
  tags.save([{ name: 'Bug' }, { name: 'Rank change' }]);
  const { id } = openTicket();
  bot.tagTicket(id, STAFF, ['Bug']);
  bot.tagTicket(id, STAFF, ['Rank change']);
  assert.deepEqual(tags.parse(q.getTicket.get(id).tags), ['Rank change']);
  const lines = q.messages.all(id).filter((m) => m.author_name === 'System').map((m) => m.content);
  assert.deepEqual(lines.sort(), ['Person tagged it Bug', 'Person tagged it Rank change and removed Bug']);
});

test('nobody claims a ticket they opened', async () => {
  const { id } = openTicket();
  assert.equal(await bot.claimTicket(id, { id: ID.opener, name: 'Opener' }), false);
  assert.equal(q.getTicket.get(id).claimed_by, null);
  assert.equal(await bot.claimTicket(id, STAFF), true, 'staff still can');
});

test('reopen without Discord says so instead of throwing', async () => {
  settings.update({ closeDelaySeconds: 0, ratings: false, dmOnClose: false });
  const { id } = openTicket();
  await bot.closeTicket(id, STAFF);
  bot.client.guilds.cache.delete(ID.guild);
  try {
    assert.match(String(await bot.reopenTicket(id, STAFF)), /isn’t connected to Discord/);
    assert.equal(q.getTicket.get(id).status, 'closed');
  } finally { bot.client.guilds.cache.set(ID.guild, guild); settings.update({ closeDelaySeconds: null, ratings: null, dmOnClose: null }); }
});

test('reopened tickets go in the ticket panel\'s category when no category is set', async () => {
  settings.update({ closeDelaySeconds: 0, ratings: false, dmOnClose: false, categoryId: null });
  q.insertPanel.run({ message_id: '830000000000000001', channel_id: '830000000000000002', title: null, description: null, mode: 'buttons', type_ids: null, placeholder: null, color: null, footer: null, show_list: 1, created_at: Date.now() });
  guild.channels.cache.set('830000000000000002', { id: '830000000000000002', parentId: '830000000000000003' });
  guild.channels.cache.set('830000000000000003', { id: '830000000000000003' });
  try {
    const { id } = openTicket();
    await bot.closeTicket(id, STAFF);
    await new Promise((r) => setTimeout(r, 5));
    const before = created.length;
    assert.equal(await bot.reopenTicket(id, STAFF), true);
    assert.equal(created[before].parent, '830000000000000003');
  } finally {
    q.deletePanel.run('830000000000000001'); guild.channels.cache.clear();
    settings.update({ closeDelaySeconds: null, ratings: null, dmOnClose: null });
  }
});

test('people pinged from the desk are pinged for real; roles never', async () => {
  const { id } = openTicket();
  await bot.sendFromWeb(id, STAFF, `Hi <@${ID.opener}>, <@&${ID.modRole}> and <@600000000000000555>`, [], 'HQ');
  const m = sent.at(-1);
  assert.deepEqual(m.allowedMentions.users, [ID.opener, '600000000000000555']);
  assert.deepEqual(m.allowedMentions.parse, []);
});
