// [DMO change] Stages, for types that have them switched on (appeals, reports): received, under review, awaiting
// decision, decided. Staff set the stage from HQ (POST /api/tickets/:id/stage in src/web.js) or with /stage, and the
// member is told in the ticket in plain text, the way replies from HQ read. Decided pings the opener. Kept in
// tickets.stage and stage_at (src/db.js); NULL reads as received. Moving to another type starts it over, and reopening
// a decided ticket puts it back under review.
const { SlashCommandBuilder } = require('discord.js');
const { db, q, getType } = require('./db');

const STAGES = ['received', 'review', 'decision', 'decided'];
const LABEL = { received: 'Received', review: 'Under review', decision: 'Awaiting decision', decided: 'Decided' };
// What the member reads: moving on, and going back to an earlier stage.
const AHEAD = {
  review: 'This is under review now.',
  decision: 'This is awaiting a decision now.',
  decided: 'A decision has been made on this.',
};
const BACK = {
  received: 'This has gone back to received for now.',
  review: 'This is back under review.',
  decision: 'This is back to awaiting a decision.',
};

const st = {
  set: db.prepare(`UPDATE tickets SET stage = @stage, stage_at = @at WHERE id = @id`),
};
const clean = (s) => String(s || '').replace(/[*_~`|>#\\[\]]/g, '');
const lower = (stage) => LABEL[stage].toLowerCase();
/** The ticket's stage, or null when its type has no stages. */
const stageOf = (t) => (t && getType(t.type_id)?.stages ? t.stage || 'received' : null);

const command = new SlashCommandBuilder().setName('stage').setDescription('Set where this ticket is, and tell the member')
  .addStringOption((o) => o.setName('stage').setDescription('Stage').setRequired(true)
    .addChoices(...STAGES.map((s) => ({ name: LABEL[s], value: s }))));

/** SQL for the ticket list's ?stage= filter (null: no filter). Tickets on types without stages never match. */
function where(stage, p) {
  if (!STAGES.includes(stage)) return null;
  p.stage = stage;
  return `COALESCE(stage, 'received') = @stage AND type_id IN (SELECT id FROM ticket_types WHERE stages = 1)`;
}

function stages({ channelOf, logSystem, emit }) {
  /** Move an open ticket to a stage and tell the member. Returns true (also when it's already there), or why not. */
  async function setStage(ticketId, staff, stage, via = 'HQ') {
    const t = q.getTicket.get(ticketId);
    if (!t || t.status !== 'open') return 'The ticket is closed';
    if (!getType(t.type_id)?.stages) return 'This ticket type doesn’t use stages';
    if (String(staff.id) === t.user_id) return 'You opened this ticket, so someone else on the team sets its stage';
    if (!STAGES.includes(stage)) return 'Pick one of the four stages';
    const from = stageOf(t);
    if (from === stage) return true;
    const back = STAGES.indexOf(stage) < STAGES.indexOf(from);
    const ch = await channelOf(t);
    if (!ch) return 'The ticket’s channel is missing, so the stage wasn’t changed';
    const ping = stage === 'decided';
    try {
      await ch.send({
        content: `${ping ? `<@${t.user_id}> ` : ''}${back ? BACK[stage] : AHEAD[stage]}\n-# ${clean(staff.name)} · staff${via ? `, from ${via}` : ''}`,
        allowedMentions: ping ? { users: [t.user_id] } : { parse: [] },
      });
    } catch (err) {
      return `Couldn’t post in the ticket, so the stage wasn’t changed and the member hasn’t been told: ${String(err?.message || err).slice(0, 200)}`;
    }
    st.set.run({ id: ticketId, stage, at: Date.now() });
    logSystem(ticketId, `${staff.name} ${back ? 'moved it back to' : 'set the stage to'} ${lower(stage)}`);
    emit('ticket.updated', ticketId);
    return true;
  }

  /** /stage inside a ticket (staff only; handleCommand checks that first). */
  async function slash(i, ticket, me, eph) {
    const t = q.getTicket.get(ticket.id);
    if (!getType(t?.type_id)?.stages) return eph('This ticket type doesn’t use stages.');
    const stage = i.options.getString('stage', true);
    if (stageOf(t) === stage) return eph(`It’s already at ${lower(stage)}.`);
    const r = await setStage(t.id, me, stage, null);
    return eph(r === true ? `Stage set to ${lower(stage)}. The member has been told.` : `${r}.`);
  }

  /** After a move to another type: it starts at received there, or has no stage. */
  function moved(ticketId, type) {
    st.set.run({ id: ticketId, stage: null, at: type?.stages ? Date.now() : null });
  }

  /** After a reopen: a decided ticket goes back under review. */
  function reopened(ticketId) {
    const t = q.getTicket.get(ticketId);
    if (stageOf(t) !== 'decided') return;
    st.set.run({ id: ticketId, stage: 'review', at: Date.now() });
    logSystem(ticketId, 'Back under review after the reopen');
  }

  /** The closing DM shows the stage the ticket reached. t: the ticket as it was before the close. */
  function toDm(dm, t) {
    const stage = stageOf(t);
    if (stage && dm.embeds?.[0]) dm.embeds[0].addFields({ name: 'Stage reached', value: LABEL[stage], inline: true });
  }

  return { setStage, slash, moved, reopened, toDm };
}

module.exports = Object.assign(stages, { STAGES, LABEL, command, where, stageOf });
