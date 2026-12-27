// [DMO change] Whose turn it is: 'staff' (they owe a reply) or 'member' (staff replied, waiting on the opener), kept in
// tickets.turn and turn_at (src/db.js). Every message flips it (db.js addMessage); this file covers the rest:
// - on start, tickets opened before the bot knew about turns get theirs worked out from their messages;
// - staff can set it by hand, from HQ (POST /api/tickets/:id/turn) or with /waiting, when a reply didn't hand it over
//   ("I'll look into it" leaves it with staff);
// - close requests, transfers and reopens hand it over (hand / restart / recount), without a system line of their own;
// - auto-close only looks at tickets on the member's turn (stale).
const { SlashCommandBuilder } = require('discord.js');
const { db, q } = require('./db');

const TURNS = ['staff', 'member'];
const st = {
  needing: db.prepare(`SELECT id, user_id, created_at FROM tickets WHERE status = 'open' AND turn IS NULL`),
  said: db.prepare(`SELECT author_id, is_staff, created_at FROM messages
    WHERE ticket_id = ? AND author_id IS NOT NULL AND is_note = 0 AND COALESCE(deleted, 0) = 0 ORDER BY created_at, rowid`),
  put: db.prepare(`UPDATE tickets SET turn = @turn, turn_at = @at WHERE id = @id`),
  restart: db.prepare(`UPDATE tickets SET turn = @turn, turn_at = @at, due_reminded_at = NULL, stale_warned_at = NULL WHERE id = @id`),
  stale: db.prepare(`SELECT * FROM tickets WHERE guild_id = ? AND status = 'open' AND turn = 'member'
    AND MAX(last_activity, COALESCE(turn_at, 0)) < ?`),
};

/** Whose turn it is from the ticket's messages alone: { turn, at }. */
function fromMessages(t) {
  let lastStaff = -1;
  const said = st.said.all(t.id);
  said.forEach((m, n) => { if (m.is_staff && m.author_id !== t.user_id) lastStaff = n; });
  if (said.length && lastStaff === said.length - 1) return { turn: 'member', at: said[lastStaff].created_at };
  return { turn: 'staff', at: lastStaff >= 0 ? said[lastStaff + 1].created_at : t.created_at };
}

/** Fill in tickets that have no turn yet. Returns how many. */
const backfill = db.transaction(() => {
  const list = st.needing.all();
  for (const t of list) st.put.run({ id: t.id, ...fromMessages(t) });
  return list.length;
});

/** Hand it over now, unless it's already theirs (the wait keeps its start). */
const hand = (ticketId, turn, at = Date.now()) => q.setTurn.run({ id: ticketId, turn, at }).changes > 0;
/** Theirs from now, even if it already was (a transfer or reopen starts the wait again). */
const restart = (ticketId, turn = 'staff', at = Date.now()) => st.restart.run({ id: ticketId, turn, at });
/** Work it out again from the messages (a close request taken back). */
function recount(ticketId) {
  const t = q.getTicket.get(ticketId);
  if (!t) return;
  const r = fromMessages(t);
  if (r.turn !== t.turn) st.restart.run({ id: ticketId, ...r });
  else st.put.run({ id: ticketId, ...r });
}

/** Open tickets on the member's turn that have been quiet since before `before`. */
const stale = (guildId, before) => st.stale.all(guildId, before);

const COMMAND = new SlashCommandBuilder().setName('waiting').setDescription('Say who this ticket is waiting on')
  .addStringOption((o) => o.setName('on').setDescription('Who owes the next reply').setRequired(true)
    .addChoices({ name: 'the member', value: 'member' }, { name: 'staff', value: 'staff' }));

backfill();

module.exports = function turns({ logSystem, emit }) {
  /** Staff say whose turn it is. Returns true (also when it already was), or why it couldn't. */
  function set(ticketId, staff, turn) {
    if (!TURNS.includes(turn)) return 'Say staff or member';
    const t = q.getTicket.get(ticketId);
    if (!t || t.status !== 'open') return 'The ticket is closed';
    if ((t.turn || 'staff') === turn) return true;
    q.setTurn.run({ id: ticketId, turn, at: Date.now() });
    logSystem(ticketId, `${staff.name} marked it as waiting on ${turn === 'member' ? t.user_name || 'the member' : 'staff'}`);
    emit('ticket.updated', ticketId);
    return true;
  }

  /** /waiting on:<member|staff>, inside a ticket. */
  async function command(i, ticket, me, eph) {
    const turn = i.options.getString('on', true);
    const r = set(ticket.id, me, turn);
    if (r !== true) return eph(r);
    const t = q.getTicket.get(ticket.id);
    return eph(`Waiting on ${turn === 'member' ? t.user_name || 'the member' : 'staff'}.`);
  }

  return { set, command };
};
Object.assign(module.exports, { TURNS, COMMAND, fromMessages, backfill, hand, restart, recount, stale });
