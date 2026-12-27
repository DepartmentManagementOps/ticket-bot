// [DMO change] Rating comments: after a rating of 1 to 3 stars, the DM that thanks the opener also asks what went wrong,
// with one button that opens a short form. Only the opener can answer, once, while the ticket is closed and rated 3 or
// lower. The button carries the rating's time, so a button from before a reopen and a new rating no longer works.
// Kept in tickets.rating_comment (src/db.js); reopening clears it with the rating. Staff read it in HQ, in the staff
// transcript and in Analytics (lowRatings, CSV). These interactions arrive in DMs: no guild, no member.
const { ActionRowBuilder, ButtonBuilder, ButtonStyle, ModalBuilder, TextInputBuilder, TextInputStyle, MessageFlags } = require('discord.js');
const { db, q } = require('./db');

const MIN = 5;
const MAX = 500;
const LOW = 3;

const st = {
  save: db.prepare(`UPDATE tickets SET rating_comment = @text
    WHERE id = @id AND user_id = @user AND status = 'closed' AND rating <= ${LOW} AND rated_at = @ratedAt AND rating_comment IS NULL`),
  clear: db.prepare(`UPDATE tickets SET rating_comment = NULL WHERE id = ?`),
};
const stars = (n) => `${'★'.repeat(n)}${'☆'.repeat(5 - n)}`;
const rated = (n) => `Thanks. You rated this ticket ${stars(n)}.`;

module.exports = function ratingComments({ emit }) {
  /** The thanks after a low rating, with the button. Call once the rating is saved. */
  function ask(i, ticketId, n) {
    const t = q.getTicket.get(ticketId);
    return i.update({
      content: `${rated(n)}\nSorry it wasn’t better. If you tell us what went wrong, the ticket team will read it.`,
      components: [new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(`ticket:rc:open:${ticketId}:${t.rated_at}`).setLabel('Tell us what went wrong').setStyle(ButtonStyle.Secondary))],
      allowedMentions: { parse: [] },
    });
  }

  // Why this button or form can't be used, or null when it can.
  function refusal(t, userId, ratedAt) {
    if (!t) return 'This ticket no longer exists.';
    if (userId !== t.user_id) return 'Only the person who opened the ticket can answer this.';
    if (t.status !== 'closed') return 'This ticket was reopened, so this no longer applies. You can write in the ticket instead.';
    if (t.rating_comment) return 'You’ve already told us what went wrong on this ticket. Thanks.';
    if (!t.rating || t.rating > LOW || String(t.rated_at) !== ratedAt) return 'This is from an earlier rating, so it no longer works.';
    return null;
  }

  /** The button (opens the form) and the form being sent. */
  async function interaction(i) {
    const [, , step, rawId, ratedAt] = i.customId.split(':');
    const t = q.getTicket.get(Number(rawId));
    const eph = (content) => i.reply({ content, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
    const why = refusal(t, i.user.id, ratedAt);
    if (why) return eph(why);
    if (step === 'open') {
      return i.showModal(new ModalBuilder().setCustomId(`ticket:rc:send:${t.id}:${ratedAt}`).setTitle('What went wrong').addComponents(
        new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('comment').setLabel('What went wrong? The ticket team reads this')
          .setStyle(TextInputStyle.Paragraph).setMinLength(MIN).setMaxLength(MAX).setRequired(true))));
    }
    if (step !== 'send') return eph('This button no longer works.');
    const text = String(i.fields.getTextInputValue('comment') || '').trim();
    if (text.length < MIN) return eph(`That’s a bit short. Write at least ${MIN} characters.`);
    if (text.length > MAX) return eph(`That’s over ${MAX} characters. Try saying it in fewer words.`);
    if (!st.save.run({ id: t.id, user: i.user.id, ratedAt: Number(ratedAt), text }).changes) return eph('You’ve already told us what went wrong on this ticket. Thanks.');
    emit('ticket.updated', t.id);
    const content = `${rated(t.rating)}\nThanks for telling us what went wrong. The ticket team will read it.`;
    if (i.isFromMessage?.()) return i.update({ content, components: [], allowedMentions: { parse: [] } });
    return eph(content);
  }

  return { ask, interaction, clear: (ticketId) => st.clear.run(ticketId), LOW };
};
