// [DMO change] Rating comments (src/ratingcomment.js), without Discord: a low rating asks what went wrong in the DM,
// the opener sends it once through the form, old buttons and reopened tickets are refused, and staff read it over the
// signed HQ routes (ticket, analytics, CSV, transcript) while someone else can't.
const { ID } = require('./helpers');
process.env.ROSTER_SECRET = 'c'.repeat(40);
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
const dms = [];
const fakeChannel = (id) => ({
  id, parentId: null,
  send: async (x) => ({ id: `9${Date.now()}`, createdTimestamp: Date.now(), attachments: new Map(), content: x.content || '', edit: async () => {} }),
  messages: { fetch: async () => { throw new Error('Unknown message'); } },
  delete: async () => {},
  permissionOverwrites: { cache: new Map(), edit: async () => {}, delete: async () => {} },
});
const channels = new Map();
bot.client.channels.fetch = async (id) => channels.get(id) || null;
bot.client.users.send = async (id, x) => { dms.push([id, x]); };
bot.client.guilds.cache.set(ID.guild, {
  id: ID.guild, name: 'Test', roles: { everyone: { id: ID.guild }, cache: new Map() }, members: { cache: new Map() },
  channels: { cache: new Map(), create: async () => { const c = fakeChannel(String(800000000000009000n + BigInt(channels.size))); channels.set(c.id, c); return c; } },
});

const type = types.createType({ name: 'Rating Comments', role_ids: [ID.modRole], user_ids: [] }).type;
let n = 0;
function openTicket() {
  const channelId = String(800000000000008000n + BigInt(++n));
  channels.set(channelId, fakeChannel(channelId));
  const id = Number(q.insertTicket.run({ guild_id: ID.guild, user_id: ID.opener, user_name: 'Opener', user_avatar: '', subject: `Help ${n}`, type_id: type.id, type_name: type.name, answers: '[]', created_at: Date.now() }).lastInsertRowid);
  q.setChannel.run(channelId, id);
  bot.openByChannel.set(channelId, { id, userId: ID.opener, typeId: type.id });
  return id;
}

// A DM interaction as discord.js hands it over: no guild, no member, no ticket channel. Resolves with what it answered.
function interact(customId, userId, { message = { content: '' }, fields = {}, fromMessage = true } = {}) {
  return new Promise((resolve) => {
    const user = { id: userId, username: 'u', globalName: 'Someone', bot: false, displayAvatarURL: () => '' };
    bot.client.emit(Events.InteractionCreate, {
      customId, user, channelId: 'dm-channel', guildId: null, member: null, message,
      isAutocomplete: () => false, isChatInputCommand: () => false, isStringSelectMenu: () => false, isFromMessage: () => fromMessage,
      fields: { getTextInputValue: (k) => fields[k] ?? '' },
      reply: async (x) => resolve({ reply: x }), update: async (x) => { Object.assign(message, x); resolve({ update: x }); },
      showModal: async (m) => resolve({ modal: m }),
    });
  });
}
const openerRating = async (id, stars) => interact(`ticket:rate:${id}:${stars}`, ID.opener);
const button = (out) => out.update.components[0].components[0].data.custom_id;

async function closedTicket() {
  const id = openTicket();
  await bot.closeTicket(id, STAFF, 'Done');
  return id;
}

test('a rating of 4 or 5 thanks them as before, with no question', async () => {
  settings.update({ closeDelaySeconds: 30, ratings: true, dmOnClose: false });
  const id = await closedTicket();
  const out = await openerRating(id, 5);
  assert.equal(out.update.content, 'Thanks! You rated this ticket ★★★★★.');
  assert.deepEqual(out.update.components, []);
  const four = await openerRating(await closedTicket(), 4);
  assert.deepEqual(four.update.components, []);
});

test('a rating of 1 to 3 asks what went wrong; the form saves it once and the button goes', async () => {
  const id = await closedTicket();
  const out = await openerRating(id, 2);
  assert.match(out.update.content, /^Thanks\. You rated this ticket ★★☆☆☆\.\nSorry it wasn’t better\. If you tell us what went wrong, the ticket team will read it\.$/);
  const t = q.getTicket.get(id);
  const cid = button(out);
  assert.equal(cid, `ticket:rc:open:${id}:${t.rated_at}`);
  assert.equal(out.update.components[0].components[0].data.label, 'Tell us what went wrong');

  const message = { content: out.update.content, components: out.update.components };
  const other = await interact(cid, ID.rando, { message });
  assert.match(other.reply.content, /Only the person who opened the ticket/);

  const form = await interact(cid, ID.opener, { message });
  const input = form.modal.components[0].components[0].data;
  assert.equal(form.modal.data.custom_id, `ticket:rc:send:${id}:${t.rated_at}`);
  assert.equal(input.style, 2, 'paragraph');
  assert.equal(input.min_length, 5);
  assert.equal(input.max_length, 500);
  assert.match(input.label, /ticket team reads this/);

  const short = await interact(form.modal.data.custom_id, ID.opener, { message, fields: { comment: '  no ' } });
  assert.match(short.reply.content, /at least 5 characters/);
  assert.equal(q.getTicket.get(id).rating_comment, null);

  const sent = await interact(form.modal.data.custom_id, ID.opener, { message, fields: { comment: '  Nobody answered for two days <b>  ' } });
  assert.match(sent.update.content, /^Thanks\. You rated this ticket ★★☆☆☆\.\nThanks for telling us what went wrong\./);
  assert.deepEqual(sent.update.components, [], 'the button is gone');
  assert.equal(q.getTicket.get(id).rating_comment, 'Nobody answered for two days <b>');

  const again = await interact(cid, ID.opener, { message });
  assert.match(again.reply.content, /already told us/);
  const resend = await interact(form.modal.data.custom_id, ID.opener, { message, fields: { comment: 'Something else now' } });
  assert.match(resend.reply.content, /already told us/);
  assert.equal(q.getTicket.get(id).rating_comment, 'Nobody answered for two days <b>');
});

test('3 stars asks too; reopening clears the comment, and old buttons answer in words', async () => {
  const id = await closedTicket();
  const out = await openerRating(id, 3);
  const cid = button(out);
  const form = await interact(cid, ID.opener);
  await interact(form.modal.data.custom_id, ID.opener, { fields: { comment: 'Slow replies' }, fromMessage: false });
  assert.equal(q.getTicket.get(id).rating_comment, 'Slow replies');

  assert.equal(await bot.reopenTicket(id, STAFF), true);
  let t = q.getTicket.get(id);
  assert.equal(t.rating, null);
  assert.equal(t.rating_comment, null, 'goes with the rating');
  const open = await interact(cid, ID.opener);
  assert.match(open.reply.content, /reopened/);

  // Closed and rated well this time: the old button is from an earlier rating.
  await bot.closeTicket(id, STAFF);
  await openerRating(id, 5);
  const old = await interact(cid, ID.opener);
  assert.match(old.reply.content, /earlier rating/);
  const oldForm = await interact(form.modal.data.custom_id, ID.opener, { fields: { comment: 'Still slow' } });
  assert.match(oldForm.reply.content, /earlier rating/);
  t = q.getTicket.get(id);
  assert.equal(t.rating_comment, null);

  const gone = await interact('ticket:rc:open:999999:1', ID.opener);
  assert.match(gone.reply.content, /no longer exists/);
});

test('staff read it over HQ; analytics lists low ratings; the CSV has it last; others are refused', async () => {
  const stub = Object.assign(Object.create(bot), {
    isReady: () => true,
    getAccess: async (uid) => ({ ...access.NONE, roleIds: uid === ID.person ? [ID.modRole] : [], userId: uid }),
  });
  const web = require('../src/web')(stub);
  await new Promise((r) => web.once('listening', r));
  after(() => { web.closeAllConnections?.(); web.close(); });
  const base = `http://127.0.0.1:${web.address().port}`;
  const call = (method, path, user) => {
    const u = JSON.stringify(user), ts = Math.floor(Date.now() / 1000);
    const hash = crypto.createHash('sha256').update('').digest('hex');
    const sig = crypto.createHmac('sha256', process.env.ROSTER_SECRET).update(`${ts}.${method}.${path}.${hash}.${u}`).digest('hex');
    return fetch(base + path, { method, headers: { 'X-Tickets-Timestamp': String(ts), 'X-Tickets-Signature': sig, 'X-HQ-User': u, 'X-Requested-With': 'fetch' } });
  };
  const staff = { id: ID.person, name: 'Staff Person', avatar: '', admin: false, office: '' };
  const id = await closedTicket();
  const out = await openerRating(id, 1);
  const form = await interact(button(out), ID.opener);
  await interact(form.modal.data.custom_id, ID.opener, { fields: { comment: '=Rude, "really" rude' } });

  const got = await (await call('GET', `/api/tickets/${id}`, staff)).json();
  assert.equal(got.ticket.rating, 1);
  assert.equal(got.ticket.rating_comment, '=Rude, "really" rude');
  assert.equal((await call('GET', `/api/tickets/${id}`, { ...staff, id: ID.rando })).status, 404, 'not theirs and not their type');

  const a = await (await call('GET', '/api/analytics?days=30', staff)).json();
  assert.ok(Array.isArray(a.lowRatings));
  assert.ok(a.lowRatings.length <= 20);
  assert.ok(a.lowRatings.every((r) => r.rating >= 1 && r.rating <= 3));
  const row = a.lowRatings.find((r) => r.id === id);
  assert.deepEqual(Object.keys(row).sort(), ['claimed_by_name', 'comment', 'id', 'rated_at', 'rating', 'subject', 'type_name']);
  assert.equal(row.comment, '=Rude, "really" rude');
  assert.equal(a.lowRatings[0].id, id, 'most recent first');
  const other = await (await call('GET', `/api/analytics?days=30&type=${type.id + 1000}`, staff)).json();
  assert.deepEqual(other.lowRatings, [], 'the type filter applies');
  const tagged = await (await call('GET', '/api/analytics?days=30&tag=nothing', staff)).json();
  assert.deepEqual(tagged.lowRatings, [], 'the tag filter applies');
  const rando = await (await call('GET', '/api/analytics?days=30', { ...staff, id: ID.rando }));
  if (rando.status === 200) assert.ok(!(await rando.json()).lowRatings.some((r) => r.id === id), 'scope applies');

  const csv = await (await call('GET', '/api/analytics/export.csv?days=30', staff)).text();
  const lines = csv.trim().split('\r\n');
  assert.match(lines[0], /"Tags","Rating comment"$/);
  const line = lines.find((l) => l.startsWith(`"${id}",`));
  assert.ok(line.endsWith(`"'=Rude, ""really"" rude"`), 'last, quoted, formula neutralised');

  const staffCopy = await (await call('GET', `/api/tickets/${id}/transcript.html`, staff)).text();
  assert.match(staffCopy, /Rating comment<\/dt><dd>=Rude, &quot;really&quot; rude/);
  const { renderTranscript } = require('../src/transcript');
  assert.doesNotMatch(renderTranscript(q.getTicket.get(id), [], { includeNotes: false }), /Rating comment/, 'not in the opener’s copy');
  settings.update({ closeDelaySeconds: null, ratings: null, dmOnClose: null });
});
