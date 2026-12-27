// [DMO change] Handover notes (src/handover.js), without Discord: /transfer needs its note, the Transfer menu opens the
// note's form as its first response, the form moves the ticket, and the note is saved first, staff only.
const { ID } = require('./helpers');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Events } = require('discord.js');
const bot = require('../src/bot');
const types = require('../src/types');
const { q, addMessage } = require('../src/db');
const { check, noteText, MAX } = require('../src/handover');

const sent = [];
const channel = {
  id: ID.channel, parentId: null,
  send: async (x) => { sent.push(x); return { id: String(Date.now()), createdTimestamp: Date.now() }; },
  edit: async () => {}, delete: async () => {},
  permissionOverwrites: { cache: new Map(), edit: async () => {}, delete: async () => {} },
};
bot.client.channels.fetch = async (id) => (id.startsWith('8000') ? channel : null);
bot.client.guilds.cache.set(ID.guild, { id: ID.guild, name: 'Test', roles: { everyone: { id: ID.guild }, cache: new Map() }, channels: { cache: new Map() }, members: { cache: new Map() } });

const from = types.createType({ name: 'Handover From', role_ids: [ID.modRole], user_ids: [] }).type;
const to = types.createType({ name: 'Handover To', role_ids: [ID.modRole], user_ids: [] }).type;
let n = 0;
function openTicket() {
  const channelId = String(800000000000009000n + BigInt(++n));
  const id = Number(q.insertTicket.run({ guild_id: ID.guild, user_id: ID.opener, user_name: 'Opener', user_avatar: '', subject: 'Help', type_id: from.id, type_name: from.name, answers: '[]', created_at: Date.now() }).lastInsertRowid);
  q.setChannel.run(channelId, id);
  bot.openByChannel.set(channelId, { id, userId: ID.opener, typeId: from.id });
  return { id, channelId };
}
const user = { id: ID.person, username: 'Person', globalName: 'Person', bot: false, displayAvatarURL: () => '' };
const member = { id: ID.person, permissions: { has: () => false }, roles: { cache: new Map([[ID.modRole, {}]]) } };

// An interaction as discord.js hands it over; resolves once it has answered (replied, updated or opened a form).
function fire(base) {
  return new Promise((resolve) => {
    const calls = [];
    const end = (kind) => (x) => { calls.push([kind, x]); if (kind !== 'deferUpdate' && kind !== 'deferReply') resolve(calls); };
    bot.client.emit(Events.InteractionCreate, {
      user, member, isAutocomplete: () => false, isChatInputCommand: () => false, isStringSelectMenu: () => false,
      reply: end('reply'), update: end('update'), showModal: end('showModal'), editReply: end('editReply'),
      deferReply: end('deferReply'), deferUpdate: end('deferUpdate'), followUp: end('followUp'),
      ...base,
    });
  });
}
const notes = (id) => q.messages.all(id).filter((m) => m.is_note);
const systemLines = (id) => q.messages.all(id).filter((m) => !m.author_id).map((m) => m.content);

test('the note: required, trimmed, 1,000 characters at most, worded for the next team', () => {
  assert.match(check('  ').error, /handover note/);
  assert.match(check('x'.repeat(MAX + 1)).error, /1,000 characters/);
  assert.equal(check(' Waiting on logs.\r\n ').text, 'Waiting on logs.');
  assert.equal(noteText('CPM Reports', 'Waiting on logs.'), 'Handover to CPM Reports: Waiting on logs.');
});

test('/transfer: refused without a note; with one, the note is saved first, then it moves', async () => {
  const { id, channelId } = openTicket();
  const opts = (o) => ({ getString: (k) => o[k] ?? null, getBoolean: () => null, getUser: () => null });
  const cmd = (o) => fire({ channelId, channel, commandName: 'transfer', isChatInputCommand: () => true, options: opts(o) });

  let calls = await cmd({ type: String(to.id), note: '   ' });
  assert.match(calls.at(-1)[1].content, /Write a short handover note/);
  assert.equal(q.getTicket.get(id).type_id, from.id, 'not moved');
  assert.equal(notes(id).length, 0);

  calls = await cmd({ type: String(from.id), note: 'Same team' });
  assert.match(calls.at(-1)[1].content, /already Handover From/);
  assert.equal(notes(id).length, 0);

  calls = await cmd({ type: String(to.id), note: 'Checked the logs; needs a CPM case.' });
  assert.match(calls.at(-1)[1], /Moved to Handover To/);
  assert.equal(q.getTicket.get(id).type_id, to.id);
  const [note] = notes(id);
  assert.equal(note.content, 'Handover to Handover To: Checked the logs; needs a CPM case.');
  assert.equal(note.author_id, ID.person);
  const all = q.messages.all(id).map((m) => m.content);
  assert.ok(all.indexOf(note.content) < all.indexOf(`Person transferred the ticket to ${to.name}`), 'the note comes before the move');
  assert.ok(!sent.some((x) => JSON.stringify(x).includes('Checked the logs')), 'the note never goes to Discord');
});

test('Transfer menu: picking a type opens the form first; sending it moves the ticket', async () => {
  const { id, channelId } = openTicket();
  let calls = await fire({ channelId, channel, customId: 'ticket:set:transfer', isStringSelectMenu: () => true, values: [String(to.id)] });
  assert.equal(calls.length, 1, 'nothing answered before the form');
  assert.equal(calls[0][0], 'showModal');
  const modal = calls[0][1].toJSON();
  assert.equal(modal.custom_id, `ticket:m:handover:${to.id}`);
  assert.equal(modal.components[0].components[0].label, 'Handover note');
  assert.equal(modal.components[0].components[0].max_length, MAX);
  assert.equal(q.getTicket.get(id).type_id, from.id, 'not moved until the form is sent');

  // A type that's gone, or the one it's already: said on the menu's message, no form.
  calls = await fire({ channelId, channel, customId: 'ticket:set:transfer', isStringSelectMenu: () => true, values: [String(from.id)] });
  assert.equal(calls[0][0], 'update');
  assert.match(calls[0][1].content, /already/);

  calls = await fire({ channelId, channel, customId: modal.custom_id, isFromMessage: () => true, fields: { getTextInputValue: () => 'Opener wants an appeal.' } });
  assert.deepEqual(calls.map((c) => c[0]), ['deferUpdate', 'editReply']);
  assert.match(calls.at(-1)[1].content, /Moved to Handover To/);
  assert.deepEqual(calls.at(-1)[1].components, []);
  assert.equal(q.getTicket.get(id).type_id, to.id);
  assert.deepEqual(notes(id).map((m) => m.content), ['Handover to Handover To: Opener wants an appeal.']);
  assert.ok(systemLines(id).includes(`Person transferred the ticket to ${to.name}`));
});

test('the form refuses staff of other types and a ticket that has moved on', async () => {
  const { id, channelId } = openTicket();
  const outsider = { ...member, id: ID.rando, roles: { cache: new Map() } };
  let calls = await fire({ channelId, channel, member: outsider, user: { ...user, id: ID.rando }, customId: `ticket:m:handover:${to.id}`, isFromMessage: () => true, fields: { getTextInputValue: () => 'x' } });
  assert.match(calls[0][1].content, /Only staff/);
  q.setType.run({ id, type_id: to.id, type_name: to.name });
  bot.openByChannel.get(channelId).typeId = to.id;
  calls = await fire({ channelId, channel, customId: `ticket:m:handover:${to.id}`, isFromMessage: () => true, fields: { getTextInputValue: () => 'x' } });
  assert.match(calls[0][1].content, /already/);
  assert.equal(notes(id).length, 0);
});

test('messages written in the same millisecond keep their order', () => {
  const { id } = openTicket(), at = Date.now();
  ['a', 'b', 'c'].forEach((x) => addMessage({ id: `same-${x}`, ticket_id: id, author_id: null, author_name: 'System', author_avatar: null, content: x, attachments: '[]', is_staff: 1, via_web: 0, created_at: at }));
  assert.deepEqual(q.messages.all(id).map((m) => m.content), ['a', 'b', 'c']);
});
