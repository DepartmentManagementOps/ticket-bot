// [DMO change] Whose turn it is (src/turn.js): the flip on each message, working it out for old tickets, staff setting
// it by hand (HQ route and /waiting), close requests, transfers and reopens, and auto-close only on the member's turn.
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
const turn = require('../src/turn');
const { q, addMessage } = require('../src/db');

const STAFF = { id: ID.person, name: 'Person', avatar: '' };
const OPENER = { id: ID.opener, name: 'Opener', avatar: '' };
const sent = [];
const messages = new Map();
const fakeChannel = (id) => ({
  id, parentId: null,
  send: async (x) => {
    const m = { id: `9${Date.now()}${sent.length}`, createdTimestamp: Date.now(), attachments: new Map(), content: x.content || '', edit: async (e) => { Object.assign(m, e); return m; } };
    sent.push({ channel: id, ...x }); messages.set(m.id, m); return m;
  },
  messages: { fetch: async (mid) => messages.get(mid) || Promise.reject(new Error('Unknown message')) },
  delete: async () => {}, edit: async () => {},
  permissionOverwrites: { cache: new Map(), edit: async () => {}, delete: async () => {} },
});
const channels = new Map();
bot.client.channels.fetch = async (id) => channels.get(id) || null;
bot.client.users.send = async () => {};
bot.client.guilds.cache.set(ID.guild, { id: ID.guild, name: 'Test', roles: { everyone: { id: ID.guild }, cache: new Map() }, channels: { cache: new Map() }, members: { cache: new Map() } });

const type = types.createType({ name: 'Turns', role_ids: [ID.modRole], user_ids: [] }).type;
const other = types.createType({ name: 'Turns Elsewhere', role_ids: [ID.modRole], user_ids: [] }).type;
const H = 3600_000;
let n = 0;
function openTicket({ opener = ID.opener, at = Date.now() } = {}) {
  const channelId = String(800000000000009000n + BigInt(++n));
  channels.set(channelId, fakeChannel(channelId));
  const id = Number(q.insertTicket.run({ guild_id: ID.guild, user_id: opener, user_name: 'Opener', user_avatar: '', subject: 'Help', type_id: type.id, type_name: type.name, answers: '[]', created_at: at }).lastInsertRowid);
  q.setChannel.run(channelId, id);
  bot.openByChannel.set(channelId, { id, userId: opener, typeId: type.id });
  return { id, channelId };
}
let m = 0;
const say = (ticketId, authorId, isStaff, at, extra = {}) => addMessage({
  id: `t${++m}`, ticket_id: ticketId, author_id: authorId, author_name: 'x', author_avatar: '', content: 'hi', attachments: '[]', is_staff: isStaff ? 1 : 0, via_web: 0, created_at: at, ...extra,
});
const get = (id) => q.getTicket.get(id);
const systemLines = (id) => q.messages.all(id).filter((x) => !x.author_id).map((x) => x.content);

test('each message hands the turn over; a second message from the member keeps the wait’s start', () => {
  const t0 = Date.now() - 10 * H;
  const { id } = openTicket({ at: t0 });
  say(id, ID.opener, false, t0 + 1000);
  assert.equal(get(id).turn, 'staff');
  assert.equal(get(id).turn_at, t0 + 1000);
  say(id, ID.opener, false, t0 + H);
  assert.equal(get(id).turn_at, t0 + 1000, 'the clock does not restart');
  say(id, ID.person, true, t0 + 2 * H);
  assert.deepEqual([get(id).turn, get(id).turn_at], ['member', t0 + 2 * H]);
  say(id, ID.person, true, t0 + 3 * H, { is_note: 1 });
  say(id, ID.guest, false, t0 + 4 * H);
  assert.deepEqual([get(id).turn, get(id).turn_at], ['staff', t0 + 4 * H], 'someone added writing is waiting on staff');
});

test('an opener who is also staff writing makes it staff’s turn', () => {
  const { id } = openTicket({ opener: ID.person });
  say(id, ID.rando, true, Date.now() - 2000);
  assert.equal(get(id).turn, 'member');
  say(id, ID.person, true, Date.now() - 1000);
  assert.equal(get(id).turn, 'staff');
});

test('on start, old tickets get their turn from their messages', () => {
  const t0 = Date.now() - 20 * H;
  const nothing = openTicket({ at: t0 }).id;
  const staffLast = openTicket({ at: t0 }).id;
  const memberAfter = openTicket({ at: t0 }).id;
  const staffOpener = openTicket({ at: t0, opener: ID.person }).id;
  say(staffLast, ID.opener, false, t0 + 1);
  say(staffLast, ID.rando, true, t0 + 2);
  say(staffLast, ID.rando, true, t0 + 3, { is_note: 1 });
  say(staffLast, ID.opener, false, t0 + 4);
  say(memberAfter, ID.rando, true, t0 + 1);
  say(memberAfter, ID.guest, false, t0 + 5);
  say(memberAfter, ID.opener, false, t0 + 6);
  say(staffOpener, ID.rando, true, t0 + 1);
  say(staffOpener, ID.person, true, t0 + 7);
  q.deleteMessage.run(`t${m - 5}`);
  for (const id of [nothing, staffLast, memberAfter, staffOpener]) prepNull(id);
  assert.equal(turn.backfill(), 4);
  assert.deepEqual([get(nothing).turn, get(nothing).turn_at], ['staff', t0]);
  assert.deepEqual([get(staffLast).turn, get(staffLast).turn_at], ['member', t0 + 2], 'notes and deleted messages don’t count');
  assert.deepEqual([get(memberAfter).turn, get(memberAfter).turn_at], ['staff', t0 + 5], 'from the first message after staff’s reply');
  assert.deepEqual([get(staffOpener).turn, get(staffOpener).turn_at], ['staff', t0 + 7]);
  assert.equal(turn.backfill(), 0, 'only once');
});
// Clear a ticket's turn (as before this version) without going through the shared statement's guard.
function prepNull(id) { require('../src/db').db.prepare('UPDATE tickets SET turn = NULL, turn_at = NULL WHERE id = ?').run(id); }

test('staff set it by hand; setting what it already is does nothing', () => {
  const { id } = openTicket();
  assert.equal(bot.setTurn(id, STAFF, 'staff'), true);
  assert.equal(get(id).turn, null, 'NULL already reads as staff');
  assert.equal(systemLines(id).length, 0);
  assert.equal(bot.setTurn(id, STAFF, 'member'), true);
  assert.equal(get(id).turn, 'member');
  assert.ok(systemLines(id).includes('Person marked it as waiting on Opener'));
  assert.equal(bot.setTurn(id, STAFF, 'member'), true);
  assert.equal(systemLines(id).length, 1);
  assert.equal(bot.setTurn(id, STAFF, 'staff'), true);
  assert.ok(systemLines(id).includes('Person marked it as waiting on staff'));
  assert.match(bot.setTurn(id, STAFF, 'nobody'), /staff or member/);
});

test('close requests: asking waits on the member, Keep open hands it back, withdrawing recounts', async () => {
  settings.update({ closeDelaySeconds: 30, ratings: false, dmOnClose: false });
  const t0 = Date.now() - 5 * H;
  const { id } = openTicket({ at: t0 });
  say(id, ID.opener, false, t0 + 1);
  await bot.askToClose(id, STAFF);
  assert.equal(get(id).turn, 'member');
  assert.equal(await bot.withdrawCloseRequest(id, STAFF), true);
  assert.deepEqual([get(id).turn, get(id).turn_at], ['staff', t0], 'no staff reply yet: since it opened');
  await bot.askToClose(id, STAFF);
  const msg = messages.get(get(id).close_request_msg);
  const out = {};
  await bot.closeRequestButton({ customId: `ticket:cr:keep:${id}`, user: { id: ID.opener }, message: msg, reply: async (x) => { out.r = x; }, update: async (x) => { out.u = x; } }, OPENER);
  assert.equal(get(id).turn, 'staff');
  assert.ok(Date.now() - get(id).turn_at < 5000, 'from now');
});

test('transfer and reopen make it staff’s turn, starting now', async () => {
  const t0 = Date.now() - 5 * H;
  const { id } = openTicket({ at: t0 });
  say(id, ID.opener, false, t0 + 1);
  await bot.transferTicket(id, STAFF, other.id);
  assert.equal(get(id).turn, 'staff');
  assert.ok(get(id).turn_at > t0 + H);
  say(id, ID.person, true, Date.now());
  await bot.closeTicket(id, STAFF);
  assert.equal(await bot.reopenTicket(id, STAFF), true);
  assert.equal(get(id).turn, 'staff');
  await bot.closeTicket(id, STAFF);
});

test('/waiting: staff only, sets it either way', async () => {
  const { id, channelId } = openTicket();
  const run = (by, roles, on) => new Promise((resolve) => {
    bot.client.emit(Events.InteractionCreate, {
      channelId, channel: channels.get(channelId), commandName: 'waiting', user: { id: by, username: 'Mod', globalName: 'Mod', displayAvatarURL: () => '' },
      member: { id: by, permissions: { has: () => false }, roles: { cache: new Map(roles.map((r) => [r, {}])) } },
      isAutocomplete: () => false, isChatInputCommand: () => true,
      options: { getString: (k) => (k === 'on' ? on : null) },
      reply: async (x) => resolve(x.content),
    });
  });
  assert.match(await run(ID.opener, [], 'member'), /Only staff/);
  assert.equal(get(id).turn, null);
  assert.equal(await run(ID.rando, [ID.modRole], 'member'), 'Waiting on Opener.');
  assert.equal(get(id).turn, 'member');
  assert.equal(await run(ID.rando, [ID.modRole], 'staff'), 'Waiting on staff.');
  assert.equal(get(id).turn, 'staff');
  const cmd = turn.COMMAND.toJSON();
  assert.equal(cmd.name, 'waiting');
  assert.deepEqual(cmd.options[0].choices.map((c) => c.value), ['member', 'staff']);
});

test('auto-close: only tickets waiting on the member, never one handed back to staff', async () => {
  settings.update({ autoCloseHours: 24, autoCloseGraceHours: 12 });
  const old = Date.now() - 48 * H;
  const onStaff = openTicket({ at: old }).id;
  say(onStaff, ID.opener, false, old + 1);
  const onMember = openTicket({ at: old }).id;
  say(onMember, ID.person, true, old + 1);
  const askedLately = openTicket({ at: old }).id;
  say(askedLately, ID.person, true, old + 1);
  q.setTurn.run({ id: askedLately, turn: 'staff', at: old + 2 });
  q.setTurn.run({ id: askedLately, turn: 'member', at: Date.now() - H });

  const before = sent.length;
  await bot.sweepInactive();
  assert.equal(get(onStaff).stale_warned_at, null, 'staff’s turn: never warned');
  assert.ok(get(onMember).stale_warned_at, 'member’s turn: warned');
  assert.equal(get(askedLately).stale_warned_at, null, 'quiet time counts from when it became their turn');
  const warning = sent.slice(before).find((x) => x.channel === get(onMember).channel_id);
  assert.match(warning.embeds[0].data.description, /waiting on your reply.*close in \*\*12h\*\* unless you reply/);
  assert.ok(systemLines(onMember).some((x) => /No reply from Opener for 24h/.test(x)));

  // Warned long ago, then handed back to staff: it stays open.
  const handedBack = openTicket({ at: old }).id;
  say(handedBack, ID.person, true, old + 1);
  q.setStaleWarned.run(Date.now() - 20 * H, handedBack);
  q.setStaleWarned.run(Date.now() - 20 * H, onMember);
  assert.equal(bot.setTurn(handedBack, STAFF, 'staff'), true);
  await bot.sweepInactive();
  assert.equal(get(handedBack).status, 'open');
  assert.equal(get(onStaff).status, 'open');
  assert.equal(get(onMember).status, 'closed');
  assert.equal(get(onMember).close_reason, 'Closed for inactivity');
  settings.update({ autoCloseHours: null, autoCloseGraceHours: null });
});

test('HQ: the turn route, counts and lists by turn', async () => {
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
  let r = await call('POST', `/api/tickets/${id}/turn`, { turn: 'member' }, staff);
  assert.equal(r.status, 200);
  const one = await (await call('GET', `/api/tickets/${id}`, null, staff)).json();
  assert.equal(one.ticket.turn, 'member');
  assert.equal((await call('POST', `/api/tickets/${id}/turn`, { turn: 'later' }, staff)).status, 400);
  assert.equal((await call('POST', `/api/tickets/${id}/turn`, { turn: 'staff' }, { ...staff, id: ID.rando })).status, 404);
  assert.equal((await call('POST', `/api/tickets/${id}/turn`, { turn: 'staff' }, { ...staff, id: ID.opener })).status, 403, 'the opener can’t');

  const ids = async (status) => (await (await call('GET', `/api/tickets?status=${status}&limit=100`, null, staff)).json()).tickets.map((t) => t.id);
  assert.ok((await ids('member')).includes(id));
  assert.ok(!(await ids('staff')).includes(id));
  const fresh = openTicket().id;
  assert.ok((await ids('staff')).includes(fresh), 'no turn yet reads as staff');

  const stats = await (await call('GET', '/api/stats', null, staff)).json();
  const open = (await (await call('GET', '/api/tickets?status=open&limit=100', null, staff)).json()).tickets;
  assert.equal(stats.needs_reply, open.filter((t) => t.turn === 'staff').length);
  const ov = await (await call('GET', '/api/overview', null, staff)).json();
  assert.equal(ov.kpi.needsReply, stats.needs_reply);
  assert.equal(ov.kpi.withMember, open.filter((t) => t.turn === 'member').length);
  await bot.closeTicket(id, STAFF);
  assert.equal((await call('POST', `/api/tickets/${id}/turn`, { turn: 'staff' }, staff)).status, 400, 'open tickets only');
  settings.update({ closeDelaySeconds: null, ratings: null, dmOnClose: null });
});
