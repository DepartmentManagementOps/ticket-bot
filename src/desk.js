// [DMO change] What HQ's desk needs besides the ticket's own row: whose turn it is, when a reply is due and the stage.
// FEATURES tells HQ what this version can do (/api/me), so it hides what an older bot doesn't have.
const { getType } = require('./db');

const FEATURES = ['turn', 'targets', 'notice', 'ratingComment', 'stages'];
const HOUR = 3600_000;

/** When staff should have replied by, or null: no target on the type, the member's turn, or closed. */
function dueAt(t) {
  const hours = getType(t.type_id)?.reply_hours;
  if (!hours || t.status !== 'open' || t.turn === 'member') return null;
  return (t.turn_at || t.created_at) + hours * HOUR;
}

const extras = (t) => ({
  turn: t.turn || 'staff',
  turn_at: t.turn_at || t.created_at,
  due_at: dueAt(t),
  stage: getType(t.type_id)?.stages ? t.stage || 'received' : null,
});

module.exports = { FEATURES, dueAt, extras };
