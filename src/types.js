// Ticket type create/edit/delete rules (dashboard → Settings → Ticket types).
// Every change emits a 'config' event; the bot re-renders posted panels when it hears one.
const { db, q, getTypes, getType, invalidateTypes } = require('./db');
const bus = require('./bus');
const { normalizeRule } = require('./roster');
const { markPastDue } = require('./targets');   // [DMO change] reply targets

const STYLES = ['Primary', 'Secondary', 'Success', 'Danger'];
const SNOWFLAKE = /^\d{17,20}$/;
const MAX_TYPES = 25; // Discord: 5 rows × 5 buttons per panel
const MAX_QUESTIONS = 4; // Discord modals hold 5 inputs; one is the subject
const INTRO_TITLE_MAX = 100;   // a "# " heading in the message, with the pings under it
const INTRO_MESSAGE_MAX = 2000;

function validateQuestions(list) {
  if (list == null) return { value: null };
  if (!Array.isArray(list) || list.length > MAX_QUESTIONS) return { error: `Up to ${MAX_QUESTIONS} form questions` };
  const out = [];
  for (const raw of list) {
    const label = String(raw?.label || '').trim();
    if (!label) continue;
    if (label.length > 45) return { error: 'Question labels must be 45 characters or fewer' };
    out.push({
      label,
      style: raw.style === 'short' ? 'short' : 'paragraph',
      required: raw.required !== false,
      placeholder: String(raw.placeholder || '').trim().slice(0, 100),
    });
  }
  return { value: out.length ? JSON.stringify(out) : null };
}

function validateEmoji(emoji) {
  return !emoji || /^<a?:\w{2,32}:\d{17,20}>$/.test(emoji)
    || (emoji.length <= 16 && /\p{Extended_Pictographic}/u.test(emoji) && !/[\w\s]/.test(emoji));
}

function validateType(body) {
  const name = String(body.name || '').trim();
  if (!name || name.length > 80) return { error: 'Name must be 1–80 characters' };
  if (getTypes().some((t) => t.id !== body.id && t.name.toLowerCase() === name.toLowerCase())) return { error: `A ticket type called "${name}" already exists` };
  const emoji = String(body.emoji || '').trim();
  if (!validateEmoji(emoji)) return { error: 'Emoji must be a single emoji or a custom emoji like <:name:123456789012345678>' };
  const roleIds = Array.isArray(body.role_ids) ? [...new Set(body.role_ids.map(String))] : [];
  if (roleIds.some((r) => !SNOWFLAKE.test(r)) || roleIds.length > 25) return { error: 'Invalid roles' };
  const userIds = Array.isArray(body.user_ids) ? [...new Set(body.user_ids.map(String))] : [];
  if (userIds.some((u) => !SNOWFLAKE.test(u)) || userIds.length > 25) return { error: 'People must be Discord user IDs (up to 25)' };
  const categoryId = body.category_id ? String(body.category_id) : null;
  if (categoryId && !SNOWFLAKE.test(categoryId)) return { error: 'Category must be a Discord channel ID' };
  const logChannelId = body.log_channel_id ? String(body.log_channel_id) : null;
  if (logChannelId && !SNOWFLAKE.test(logChannelId)) return { error: 'Transcript channel must be a Discord channel ID' };
  if (body.style && !STYLES.includes(body.style)) return { error: `Button colour must be one of ${STYLES.join(', ')}` };
  // Roster rule: roster members (by rank, roster or department) who also get these tickets. See src/roster.js.
  if (body.roster_rule != null && typeof body.roster_rule !== 'object') return { error: 'Invalid roster rule' };
  const rule = normalizeRule(body.roster_rule);
  const qs = validateQuestions(body.questions);
  if (qs.error) return { error: qs.error };
  // Opening message (optional): a heading and what the bot says first. Empty = the plain opening.
  const introTitle = String(body.intro_title || '').trim();
  const introMessage = String(body.intro_message || '').trim();
  if (introTitle.length > INTRO_TITLE_MAX) return { error: `The opening heading can be ${INTRO_TITLE_MAX} characters at most` };
  if (introMessage.length > INTRO_MESSAGE_MAX) return { error: `The opening message can be ${INTRO_MESSAGE_MAX} characters at most` };
  // [DMO change] Reply target in hours (empty: none), and whether its tickets go through stages.
  const replyHours = body.reply_hours === undefined || body.reply_hours === null || body.reply_hours === '' ? null : Number(body.reply_hours);
  if (replyHours !== null && (!Number.isInteger(replyHours) || replyHours < 1 || replyHours > 720)) return { error: 'The reply target must be a whole number of hours from 1 to 720' };
  return {
    row: {
      name,
      emoji: emoji || null,
      description: String(body.description || '').trim().slice(0, 100) || null,
      role_ids: JSON.stringify(roleIds),
      user_ids: JSON.stringify(userIds),
      roster_rule: rule ? JSON.stringify(rule) : null,
      category_id: categoryId,
      log_channel_id: logChannelId,
      style: body.style || 'Primary',
      enabled: body.enabled === false ? 0 : 1,
      questions: qs.value,
      intro_title: introTitle || null,
      intro_message: introMessage || null,
      reply_hours: replyHours,
      stages: body.stages === true || body.stages === 1 ? 1 : 0,
    },
  };
}

const changed = () => { invalidateTypes(); bus.emit('config', { keys: ['types'] }); };

function createType(body) {
  if (getTypes().length >= MAX_TYPES) return { error: `Discord allows at most ${MAX_TYPES} buttons per panel` };
  const { row, error } = validateType(body || {});
  if (error) return { error };
  const id = Number(q.insertType.run(row).lastInsertRowid);
  changed();
  return { type: getType(id) };
}

// Partial update: fields left out keep their current value.
function updateType(id, patch) {
  const cur = getType(id);
  if (!cur) return { error: 'Ticket type not found', status: 404 };
  const { row, error } = validateType({ ...cur, ...patch, id: cur.id });
  if (error) return { error };
  q.updateType.run({ ...row, id: cur.id });
  if (row.reply_hours && row.reply_hours !== cur.reply_hours) markPastDue(cur.id);   // [DMO change] no ping for every old ticket at once
  changed();
  return { type: getType(cur.id) };
}

function moveType(id, dir) {
  const types = [...getTypes()];
  const i = types.findIndex((t) => t.id === Number(id));
  const j = i + (dir === 'up' ? -1 : 1);
  if (i < 0 || j < 0 || j >= types.length) return false;
  [types[i], types[j]] = [types[j], types[i]];
  db.transaction(() => types.forEach((t, idx) => q.setTypePosition.run(idx, t.id)))();
  changed();
  return true;
}

// Existing tickets keep their type name; only head staff/admins can handle them afterwards.
function deleteType(id) {
  const ok = q.deleteType.run(Number(id)).changes > 0;
  if (ok) changed();
  return ok;
}

module.exports = {
  STYLES, MAX_TYPES, MAX_QUESTIONS, INTRO_TITLE_MAX, INTRO_MESSAGE_MAX, validateType, createType, updateType, moveType, deleteType,
};
