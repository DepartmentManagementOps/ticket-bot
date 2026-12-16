// Settings, ticket types, panels and access rules.
const { ID } = require('./helpers');
const test = require('node:test');
const assert = require('node:assert/strict');
const settings = require('../src/settings');
const types = require('../src/types');
const panels = require('../src/panels');
const access = require('../src/access');
const { getType } = require('../src/db');

test('settings: defaults, validation and reset', () => {
  const v = settings.get();
  assert.equal(v.maxOpen, 1);
  assert.equal(v.embedColor, '#85a16b');
  assert.equal(v.channelNameTemplate, '{type}-{number}');
  assert.equal(v.remindAfterMinutes, 0);

  assert.match(settings.update({ maxOpen: 99 }).error, /1 to 25/);
  assert.match(settings.update({ staffRoleId: 'abc' }).error, /valid Discord ID/);
  assert.match(settings.update({ embedColor: 'red' }).error, /hex colour/);
  assert.match(settings.update({ channelNameTemplate: '{type}' }).error, /\{number\}/);
  assert.match(settings.update({ nope: 1 }).error, /Unknown setting/);

  // Nothing is written when any key fails.
  assert.ok(settings.update({ maxOpen: 3, embedColor: 'bad' }).error);
  assert.equal(settings.get().maxOpen, 1);

  const r = settings.update({ maxOpen: '3', embedColor: '4CAF50', dmTranscript: 'on', channelNameTemplate: '{user}-{number}', staffRoleId: ID.modRole });
  assert.equal(r.error, undefined);
  assert.deepEqual([r.values.maxOpen, r.values.embedColor, r.values.dmTranscript, r.values.channelNameTemplate], [3, '#4caf50', true, '{user}-{number}']);

  settings.reset('channelNameTemplate');
  assert.equal(settings.get().channelNameTemplate, '{type}-{number}');
  settings.update({ welcomeMessage: '' });
  assert.equal(settings.get().welcomeMessage, '', 'welcome line may be empty on purpose');
  settings.update({ maxOpen: null, staffRoleId: null, embedColor: null, dmTranscript: null });
});

test('ticket types: create, validate, people and transcript channel', () => {
  const t = types.createType({ name: 'Command Audience', emoji: '⚠️', role_ids: [ID.modRole], user_ids: [ID.person], log_channel_id: ID.logChannel }).type;
  assert.deepEqual(t.user_ids, [ID.person]);
  assert.equal(getType(t.id).log_channel_id, ID.logChannel);

  assert.match(types.createType({ name: 'command audience' }).error, /already/i);
  assert.match(types.createType({ name: '' }).error, /name/i);
  assert.match(types.updateType(t.id, { user_ids: ['abc'] }).error, /user IDs/);
  assert.match(types.updateType(t.id, { log_channel_id: 'x' }).error, /channel ID/);

  // Partial update keeps the other fields.
  const u = types.updateType(t.id, { description: 'Urgent only' }).type;
  assert.equal(u.description, 'Urgent only');
  assert.deepEqual(u.role_ids, [ID.modRole]);

  const t2 = types.createType({ name: 'Lower Management' }).type;
  types.moveType(t2.id, 'up');
  assert.equal(require('../src/db').getTypes()[0].id, t2.id);
  types.deleteType(t2.id);
  assert.equal(getType(t2.id), null);
});

test('panels: validation', () => {
  const t = types.createType({ name: 'Billing' }).type;
  assert.ok(panels.validate({ mode: 'select', type_ids: [t.id], title: 'Support' }).row);
  assert.match(panels.validate({ mode: 'select', type_ids: [] }).error, /type/i);
  assert.match(panels.validate({ mode: 'select', type_ids: [t.id], color: 'blue' }).error, /colou?r/i);
  assert.match(panels.validate({ mode: 'select', type_ids: [t.id], title: 'x'.repeat(300) }).error, /title/i);
});

test('access: roles, named people, head staff and admins', () => {
  const t = types.createType({ name: 'Reports', role_ids: [ID.modRole], user_ids: [ID.person] }).type;
  const member = (id, roles = [], admin = false) => access.fromMember({ id, permissions: { has: () => admin }, roles: { cache: new Map(roles.map((r) => [r, {}])) } }, 1n);

  assert.ok(access.canHandle(member(ID.person), { type_id: t.id }), 'named person');
  assert.ok(access.canHandle(member(ID.rando, [ID.modRole]), { type_id: t.id }), 'role holder');
  assert.ok(!access.canHandle(member(ID.rando), { type_id: t.id }), 'nobody');
  assert.ok(access.canHandle(member(ID.rando, [], true), { type_id: t.id }), 'admin');
  assert.ok(access.typeIds(member(ID.person)).includes(t.id));
  assert.ok(!access.isStaff(member(ID.rando)));

  settings.update({ staffRoleId: '200000000000000077' });
  assert.ok(access.canHandle(member(ID.rando, ['200000000000000077']), { type_id: t.id }), 'head staff');
  settings.update({ staffRoleId: null });
});
