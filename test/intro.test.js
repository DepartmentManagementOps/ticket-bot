// The opening message of a new ticket: a type's own heading and message (Ticket Tool style), or the plain one.
const { ID } = require('./helpers');
const test = require('node:test');
const assert = require('node:assert/strict');
const bot = require('../src/bot');
const types = require('../src/types');
const settings = require('../src/settings');
const { getType } = require('../src/db');

const user = { id: ID.opener, toString: () => `<@${ID.opener}>` };
const answers = [{ q: 'What happened?', a: 'Someone broke a rule.' }];

test('opening message: heading, pings, message box, then the form', () => {
  const t = types.createType({ name: 'Executive Report', intro_title: 'Executive Management Report',
    intro_message: 'Please send a link to/upload your evidence now.\n**{staff} will respond to handle your case shortly.** Ticket {number}, {type}: {subject} for {user}.' }).type;
  assert.equal(t.intro_title, 'Executive Management Report');
  const m = bot.openingMessage({ type: getType(t.id), user, id: 7, subject: 'Report', answers, pingRoles: [ID.modRole, '200000000000000002'], earlier: 2 });
  assert.equal(m.content, `# Executive Management Report\n<@${ID.opener}> | <@&${ID.modRole}> / <@&200000000000000002>`);
  assert.equal(m.embeds.length, 2);
  const box = m.embeds[0].toJSON().description;
  assert.match(box, /^Please send a link/);
  assert.match(box, new RegExp(`<@&${ID.modRole}> / <@&200000000000000002> will respond`));
  assert.match(box, /Ticket #0007, Executive Report: Report for <@\d+>\./);
  const form = m.embeds[1].toJSON();
  assert.equal(form.title, 'Report');
  assert.equal(form.description, 'Someone broke a rule.');
  assert.doesNotMatch(form.footer.text, /staff member will be with you/, 'the message replaces the welcome line');
  assert.match(form.footer.text, /2 earlier/);
  assert.deepEqual(m.allowedMentions.roles, [ID.modRole, '200000000000000002']);
});

test('opening message: no staff to ping, heading only, message only', () => {
  let t = types.createType({ name: 'Heading only', intro_title: 'Roster help' }).type;
  let m = bot.openingMessage({ type: getType(t.id), user, id: 8, subject: 'Hi', answers });
  assert.equal(m.content, `# Roster help\n<@${ID.opener}>`);
  assert.equal(m.embeds.length, 1);
  t = types.createType({ name: 'Message only', intro_message: '{staff} will be with you.' }).type;
  m = bot.openingMessage({ type: getType(t.id), user, id: 9, subject: 'Hi', answers });
  assert.equal(m.content, `<@${ID.opener}>`);
  assert.equal(m.embeds[0].toJSON().description, 'the team will be with you.');
});

test('opening message: without one, the plain opening as before', () => {
  settings.update({ welcomeMessage: 'A staff member will be with you shortly' });
  const t = types.createType({ name: 'Plain' }).type;
  const m = bot.openingMessage({ type: getType(t.id), user, id: 10, subject: 'Hi', answers, pingRoles: [ID.modRole] });
  assert.equal(m.content, `<@${ID.opener}> <@&${ID.modRole}>`);
  assert.equal(m.embeds.length, 1);
  assert.match(m.embeds[0].toJSON().footer.text, /^A staff member will be with you shortly · 0 earlier/);
});

test('opening message: limits, clearing, and edits that leave it out keep it', () => {
  assert.match(types.createType({ name: 'Long', intro_title: 'x'.repeat(101) }).error, /heading can be 100/);
  assert.match(types.createType({ name: 'Long2', intro_message: 'x'.repeat(2001) }).error, /message can be 2000/);
  const t = types.createType({ name: 'Keep', intro_title: 'Hello', intro_message: 'World' }).type;
  assert.equal(types.updateType(t.id, { description: 'changed' }).type.intro_message, 'World');
  const c = types.updateType(t.id, { intro_title: '', intro_message: '  ' }).type;
  assert.equal(c.intro_title, null);
  assert.equal(c.intro_message, null);
});
