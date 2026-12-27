// [DMO change] Close requests: staff ask the opener whether their ticket is sorted. The bot posts the question in the
// ticket as plain text, pinging the opener, with two buttons: Close ticket and Keep open. Only the opener can answer.
// Staff can withdraw a question that hasn't been answered; closing or reopening the ticket clears it.
// Asked from HQ (POST /api/tickets/:id/close-request in src/web.js). Kept in tickets.close_requested_at, _by and
// close_request_msg (src/db.js), so HQ shows that the ticket is waiting on the opener.
const { ActionRowBuilder, ButtonBuilder, ButtonStyle, MessageFlags } = require('discord.js');
const { db, q } = require('./db');
const turn = require('./turn');   // [DMO change] asking makes it the opener's turn; Keep open hands it back; withdrawing recounts

const st = {
  set: db.prepare(`UPDATE tickets SET close_requested_at = @at, close_requested_by = @by, close_request_msg = @msg
    WHERE id = @id AND status = 'open' AND close_requested_at IS NULL`),
  clear: db.prepare(`UPDATE tickets SET close_requested_at = NULL, close_requested_by = NULL, close_request_msg = NULL WHERE id = ?`),
};
const clean = (s) => String(s || '').replace(/[*_~`|>#\\[\]]/g, '');
const QUESTION = 'Is this sorted? If it is, you can close the ticket. If not, keep it open and say what’s left.';

module.exports = function closeRequests({ channelOf, logSystem, emit, closeTicket }) {
  const buttons = (id) => [new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`ticket:cr:close:${id}`).setLabel('Close ticket').setStyle(ButtonStyle.Success),
    new ButtonBuilder().setCustomId(`ticket:cr:keep:${id}`).setLabel('Keep open').setStyle(ButtonStyle.Secondary))];

  // Take the buttons off the question and say what happened under it (it may have been deleted).
  async function settle(t, line) {
    if (!t.close_request_msg) return;
    const ch = await channelOf(t);
    const m = ch && ch.messages ? await ch.messages.fetch(t.close_request_msg).catch(() => null) : null;
    if (m) await m.edit({ content: `${m.content}\n-# ${line}`, components: [], allowedMentions: { parse: [] } }).catch(() => {});
  }

  /** Ask the opener if it's sorted. Returns true, or why it couldn't. */
  async function ask(ticketId, staff, via = 'HQ') {
    const t = q.getTicket.get(ticketId);
    if (!t || t.status !== 'open') return 'The ticket is closed';
    if (t.close_requested_at) return 'They’ve already been asked and haven’t answered yet';
    const ch = await channelOf(t);
    if (!ch) return 'The ticket’s channel is missing';
    const msg = await ch.send({
      content: `<@${t.user_id}> ${QUESTION}\n-# ${clean(staff.name)} · staff, asking from ${via}`,
      components: buttons(ticketId),
      allowedMentions: { users: [t.user_id] },
    });
    st.set.run({ id: ticketId, at: Date.now(), by: String(staff.name || '').slice(0, 80), msg: msg.id });
    turn.hand(ticketId, 'member');
    logSystem(ticketId, `${staff.name} asked ${t.user_name || 'the opener'} if it’s sorted`);
    emit('ticket.updated', ticketId);
    return true;
  }

  /** Take back a question the opener hasn't answered. Returns true, or why it couldn't. */
  async function withdraw(ticketId, staff) {
    const t = q.getTicket.get(ticketId);
    if (!t || !t.close_requested_at) return 'There’s no question waiting';
    st.clear.run(ticketId);
    turn.recount(ticketId);
    await settle(t, `${clean(staff.name)} withdrew this.`);
    logSystem(ticketId, `${staff.name} withdrew the question`);
    emit('ticket.updated', ticketId);
    return true;
  }

  /** The opener pressed Close ticket or Keep open. */
  async function button(i, me) {
    const [, , choice, raw] = i.customId.split(':');
    const t = q.getTicket.get(Number(raw));
    const eph = (content) => i.reply({ content, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
    if (!t || t.status !== 'open' || !t.close_requested_at || t.close_request_msg !== i.message?.id) return eph('This has already been answered.');
    if (i.user.id !== t.user_id) return eph(`Only ${t.user_name || 'the person who opened the ticket'} can answer this.`);
    st.clear.run(t.id);
    const keep = choice !== 'close';
    await i.update({ content: `${i.message.content}\n-# ${clean(me.name)} ${keep ? 'kept it open' : 'closed it'}.`, components: [], allowedMentions: { parse: [] } });
    if (!keep) return closeTicket(t.id, me, 'The opener confirmed it’s sorted');
    turn.hand(t.id, 'staff');
    logSystem(t.id, `${me.name} kept the ticket open`);
    emit('ticket.updated', t.id);
    return true;
  }

  return { ask, withdraw, button, clear: (ticketId) => st.clear.run(ticketId) };
};
