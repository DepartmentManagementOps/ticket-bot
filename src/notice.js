// [DMO change] Known issue notices: a short line on a ticket panel ("Market purchases are delayed") so members don't
// all open tickets about the same thing. Shown as its own amber embed above the panel's embed, headed "Known issue".
// Kept in panels.notice and panels.notice_until (src/db.js; NULL until means it stays until taken down). Set from HQ
// (POST /api/admin/panels/:messageId/notice in src/web.js); the one-minute sweep in src/bot.js takes expired ones down.
const { EmbedBuilder } = require('discord.js');
const { q, db } = require('./db');
const panels = require('./panels');

const MAX = 300;
const MAX_AHEAD = 60 * 24 * 3600_000;
const COLOR = 0xc9a227;

const st = {
  set: db.prepare(`UPDATE panels SET notice = @notice, notice_until = @until WHERE message_id = @id`),
  // Only clears the notice the sweep looked at, so one set in the meantime stays.
  expire: db.prepare(`UPDATE panels SET notice = NULL, notice_until = NULL WHERE message_id = @id AND notice_until = @until`),
  expired: db.prepare(`SELECT * FROM panels WHERE notice IS NOT NULL AND notice_until IS NOT NULL AND notice_until <= ?`),
};

const live = (p, now = Date.now()) => !!(p && p.notice && (p.notice_until == null || p.notice_until > now));

/** The notice's embed for a panel, as a list: empty when it has none or it has run out. */
function embeds(p) {
  if (!live(p)) return [];
  return [new EmbedBuilder().setColor(COLOR).setTitle('Known issue').setDescription(String(p.notice).slice(0, MAX))];
}

/** { text, until } from HQ -> { notice, until } (notice null takes it down) or { error }. */
function validate(body, now = Date.now()) {
  const text = String(body?.text ?? '').replace(/\r\n/g, '\n').trim();
  if (!text) return { notice: null, until: null };
  if (text.length > MAX) return { error: `A notice can be ${MAX} characters at most` };
  const raw = body?.until;
  if (raw === undefined || raw === null || raw === '') return { notice: text, until: null };
  const until = Number(raw);
  if (!Number.isFinite(until) || until <= now) return { error: 'Pick a time in the future for it to come off' };
  if (until > now + MAX_AHEAD) return { error: 'A notice can stay up for 60 days at most' };
  return { notice: text, until: Math.round(until) };
}

/** Why Discord wouldn't take the change, in words. */
function discordError(err) {
  if (err?.code === 10003) return 'The panel’s channel is gone from Discord';
  if (err?.code === 10008) return 'The panel’s message is gone from Discord';
  if (err?.code === 50001 || err?.code === 50013) return 'The bot can’t edit messages in the panel’s channel';
  return `Discord didn’t take the change: ${err?.message || 'no reason given'}`;
}

module.exports = function notices({ client, buildPanel, listPanels }) {
  // Edit the posted panel to look like `row`. Throws Discord's error.
  async function render(row) {
    const channel = await client.channels.fetch(row.channel_id);
    if (!channel) throw Object.assign(new Error('Unknown Channel'), { code: 10003 });
    const msg = await channel.messages.fetch(row.message_id);
    await msg.edit({ ...buildPanel(panels.parse(row)), allowedMentions: { parse: [] } });
  }

  /** Put up, change or take down a panel's notice. Returns { panel, notice, until } or { error, status }. */
  async function set(messageId, body) {
    const cur = q.getPanel.get(String(messageId));
    if (!cur) return { error: 'Panel not found', status: 404 };
    const v = validate(body);
    if (v.error) return { error: v.error, status: 400 };
    try {
      await render({ ...cur, notice: v.notice, notice_until: v.until });
    } catch (err) {
      return { error: discordError(err), status: 502 };
    }
    st.set.run({ id: cur.message_id, notice: v.notice, until: v.until });
    return { panel: listPanels().find((p) => p.message_id === cur.message_id), notice: v.notice, until: v.until, title: cur.title };
  }

  /** Take down notices that have run out. One that Discord won't re-render stays stored and is tried next minute. */
  async function sweep(now = Date.now()) {
    for (const p of st.expired.all(now)) {
      try {
        await render({ ...p, notice: null, notice_until: null });
      } catch (err) {
        if (![10003, 10008].includes(err.code)) { console.error(`Notice on panel ${p.message_id} not taken down yet: ${err.message}`); continue; }
      }
      st.expire.run({ id: p.message_id, until: p.notice_until });
    }
  }

  return { set, sweep };
};
module.exports.embeds = embeds;
module.exports.validate = validate;
module.exports.live = live;
module.exports.MAX = MAX;
