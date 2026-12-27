// [DMO change] Handover notes: moving a ticket to another type takes a short summary for the next team, saved as an
// internal note (staff only, never posted in Discord) that reads "Handover to <type>: <text>". The note goes first, then
// the move, so it is there for whoever picks it up.
//   /transfer type:<type> note:<text>   the note is a required option
//   Transfer button → pick a type → a short form for the note → moved
// HQ does the same for its desk on its own server (moves and assigns there), so the website routes stay as they were.
const { ActionRowBuilder, ModalBuilder, TextInputBuilder, TextInputStyle, MessageFlags } = require('discord.js');
const { q } = require('./db');

const MAX = 1000;
const PREFIX = 'Handover to ';
const noteText = (to, text) => `${PREFIX}${to}: ${text}`;

/** The note as written, or why it can't be used. */
function check(raw) {
  const text = String(raw ?? '').replace(/\r\n?/g, '\n').trim();
  if (!text) return { error: 'Write a short handover note for the next team.' };
  if (text.length > MAX) return { error: `The handover note can be ${MAX.toLocaleString('en-GB')} characters at most.` };
  return { text };
}

module.exports = function handovers({ addNote, transferTicket, getType }) {
  // Why the ticket can't go to that type, or null.
  const blocker = (t, type) => (!t || t.status !== 'open' ? 'This ticket is closed.'
    : !type ? 'That ticket type no longer exists.'
      : type.id === t.type_id ? `It’s already ${type.name}.` : null);

  /** Note, then the move. Returns the reply for whoever did it. */
  async function move(ticketId, staff, type, text) {
    addNote(ticketId, staff, noteText(type.name, text));
    const ok = await transferTicket(ticketId, staff, type.id);
    return ok ? `🔀 Moved to ${type.name}, with your handover note.` : 'Your handover note is saved, but the ticket couldn’t be moved. Try the move again.';
  }

  /** /transfer with its note option. */
  async function command(i, ticketId, me, type) {
    const eph = (content) => i.reply({ content, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
    const why = blocker(q.getTicket.get(ticketId), type);
    if (why) return eph(why);
    const note = check(i.options.getString('note'));
    if (note.error) return eph(note.error);
    await i.deferReply({ flags: MessageFlags.Ephemeral });
    return i.editReply(await move(ticketId, me, type, note.text));
  }

  /** A type picked from the Transfer menu: the form for the note. It has to be the menu's first response. */
  function form(i, ticketId) {
    const type = getType(i.values?.[0]);
    const why = blocker(q.getTicket.get(ticketId), type);
    if (why) return i.update({ content: why, components: [], allowedMentions: { parse: [] } });
    const input = new TextInputBuilder().setCustomId('text').setLabel('Handover note').setStyle(TextInputStyle.Paragraph)
      .setPlaceholder('Where it’s at and what’s left, for the next team').setMaxLength(MAX).setRequired(true);
    return i.showModal(new ModalBuilder().setCustomId(`ticket:m:handover:${type.id}`).setTitle(`Move to ${type.name}`.slice(0, 45))
      .addComponents(new ActionRowBuilder().addComponents(input)));
  }

  /** The form sent: note, then the move, said on the menu's message. */
  async function submit(i, ticketId, me) {
    const say = (content) => (i.isFromMessage?.() ? i.update({ content, components: [], allowedMentions: { parse: [] } })
      : i.reply({ content, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } }));
    const type = getType(i.customId.split(':')[3]);
    const why = blocker(q.getTicket.get(ticketId), type);
    if (why) return say(why);
    const note = check(i.fields.getTextInputValue('text'));
    if (note.error) return say(note.error);
    if (i.isFromMessage?.()) await i.deferUpdate(); else await i.deferReply({ flags: MessageFlags.Ephemeral });
    return i.editReply({ content: await move(ticketId, me, type, note.text), components: [] });
  }

  return { command, form, submit };
};
module.exports.MAX = MAX;
module.exports.check = check;
module.exports.noteText = noteText;
