// Ticket type create/edit/delete, shared by the dashboard API and /setup in Discord so both follow the same rules.
// Every change emits a 'config' event; the bot re-renders posted panels when it hears one.
const { db, q, getTypes, getType, invalidateTypes } = require('./db');
const bus = require('./bus');

const STYLES = ['Primary', 'Secondary', 'Success', 'Danger'];
const SNOWFLAKE = /^\d{17,20}$/;
const MAX_TYPES = 25; // Discord: 5 rows × 5 buttons per panel
const MAX_QUESTIONS = 4; // Discord modals hold 5 inputs; one is the subject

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
  const categoryId = body.category_id ? String(body.category_id) : null;
  if (categoryId && !SNOWFLAKE.test(categoryId)) return { error: 'Invalid category' };
  if (body.style && !STYLES.includes(body.style)) return { error: `Button colour must be one of ${STYLES.join(', ')}` };
  const qs = validateQuestions(body.questions);
  if (qs.error) return { error: qs.error };
  return {
    row: {
      name,
      emoji: emoji || null,
      description: String(body.description || '').trim().slice(0, 100) || null,
      role_ids: JSON.stringify(roleIds),
      category_id: categoryId,
      style: body.style || 'Primary',
      enabled: body.enabled === false ? 0 : 1,
      questions: qs.value,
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

// "Label | short | optional | placeholder" per line  <->  question objects (used by /setup's form editor).
function questionsToText(list) {
  return (list || []).map((x) => [x.label, x.style === 'short' ? 'short' : 'long', x.required === false ? 'optional' : 'required', x.placeholder || '']
    .join(' | ').replace(/ \| $/, '')).join('\n');
}
function textToQuestions(text) {
  return String(text || '').split('\n').map((l) => l.trim()).filter(Boolean).map((line) => {
    const [label, style = '', req = '', ...rest] = line.split('|').map((s) => s.trim());
    return { label, style: /^s/i.test(style) ? 'short' : 'paragraph', required: !/^(o|no|false)/i.test(req), placeholder: rest.join(' | ') };
  });
}

module.exports = {
  STYLES, MAX_TYPES, MAX_QUESTIONS, validateType, createType, updateType, moveType, deleteType, questionsToText, textToQuestions,
};
