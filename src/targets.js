// [DMO change] Reply targets: a ticket type can ask staff to reply within so many hours (ticket_types.reply_hours).
// The clock runs from the start of staff's turn (tickets.turn_at) and stops while it's the member's turn (src/db.js
// setTurn). Once per turn, when an open ticket goes past its target, the bot pings whoever claimed it (or the type's
// team) in the ticket's channel, and notes it in tickets.due_reminded_at. The opener can see that message, so it only
// says how long the ticket has been waiting. Types with a target skip the global unanswered reminder.
// SQL pieces for HQ's desk (src/web.js): DUE is when a reply is due (NULL: nothing due), OVERDUE needs @now.
const cfg = require('./config');
const { db, getType } = require('./db');

const HOUR = 3600_000;
const DUE = `(CASE WHEN tickets.status = 'open' AND COALESCE(tickets.turn, 'staff') != 'member'
  THEN COALESCE(tickets.turn_at, tickets.created_at) + (SELECT reply_hours FROM ticket_types WHERE id = tickets.type_id) * ${HOUR} END)`;
const OVERDUE = `(${DUE} < @now)`;
const SORT = `${DUE} IS NULL, ${DUE} ASC, tickets.id DESC`;
// For Analytics → By type: the type's target, and the share of answered tickets whose first reply came within it.
const TARGET_HOURS = '(SELECT reply_hours FROM ticket_types WHERE id = tickets.type_id)';
const BY_TYPE = `MAX(${TARGET_HOURS}) AS target_hours,
  AVG(CASE WHEN first_response_at IS NOT NULL THEN first_response_at - created_at <= ${TARGET_HOURS} * ${HOUR} END) AS within_target`;

const st = {
  due: db.prepare(`SELECT tickets.*, ${DUE} AS due_at FROM tickets
    WHERE guild_id = @guild AND status = 'open' AND due_reminded_at IS NULL AND ${OVERDUE} ORDER BY tickets.id`),
  reminded: db.prepare(`UPDATE tickets SET due_reminded_at = ? WHERE id = ?`),
  markType: db.prepare(`UPDATE tickets SET due_reminded_at = @now
    WHERE type_id = @type AND status = 'open' AND due_reminded_at IS NULL AND ${OVERDUE}`),
};

const waited = (ms) => (ms < HOUR ? `${Math.max(1, Math.round(ms / 60000))} min` : `${Math.round(ms / HOUR)} h`);

/** A target was set or changed: tickets of that type already past it count as reminded, so they don't all ping at once. */
const markPastDue = (typeId, now = Date.now()) => st.markType.run({ type: Number(typeId), now }).changes;

function targets({ channelOf, logSystem, notice, pingRolesFor, pingUsersFor, guild }) {
  /** Ping about open tickets past their reply target, once per turn. Returns how many were pinged. */
  async function sweepDue(now = Date.now()) {
    let n = 0;
    for (const t of st.due.all({ guild: cfg.guildId, now })) {
      st.reminded.run(now, t.id);
      const type = getType(t.type_id);
      const roles = t.claimed_by ? [] : guild() ? pingRolesFor(type) : [];
      const users = t.claimed_by ? [t.claimed_by] : pingUsersFor(type).filter((u) => u !== t.user_id);
      const wait = waited(now - (t.turn_at || t.created_at));
      logSystem(t.id, `Past the ${type.reply_hours} h reply target, ${t.claimed_by ? t.claimed_by_name || 'the claimer' : 'the team'} reminded`);
      const ch = await channelOf(t);
      await ch?.send({
        content: [...roles.map((r) => `<@&${r}>`), ...users.map((u) => `<@${u}>`)].join(' ') || undefined,
        ...notice(`⏳ This ticket has been waiting **${wait}** for a reply.${t.claimed_by ? '' : ' Can someone pick it up?'}`, 0xc9a227),
        allowedMentions: { roles, users },
      }).catch((e) => console.error(`Reply target reminder for ticket ${t.id} failed:`, e.message));
      n += 1;
    }
    return n;
  }

  return { sweepDue };
}

module.exports = Object.assign(targets, { DUE, OVERDUE, SORT, BY_TYPE, markPastDue });
