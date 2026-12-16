// Panel rules, shared by the dashboard API and /setup → Panels. A panel is one message in one channel with its own
// title, text, colour, footer, style (dropdown or buttons) and its own list of ticket types.
const { getTypes } = require('./db');

const MODES = ['select', 'buttons'];
const MAX_OPTIONS = 25; // Discord: 25 dropdown options, or 5 rows × 5 buttons

// DB row -> object with parsed fields.
function parse(row) {
  if (!row) return null;
  let ids = null;
  try { const v = JSON.parse(row.type_ids || 'null'); if (Array.isArray(v)) ids = v.map(Number); } catch { /* all types */ }
  return { ...row, type_ids: ids, show_list: !!row.show_list, mode: MODES.includes(row.mode) ? row.mode : 'buttons' };
}

// Enabled ticket types shown on this panel, in the panel's order.
function typesOf(panel) {
  const enabled = getTypes().filter((t) => t.enabled);
  if (!panel.type_ids) return enabled.slice(0, MAX_OPTIONS);
  const byId = new Map(enabled.map((t) => [t.id, t]));
  return panel.type_ids.map((id) => byId.get(id)).filter(Boolean).slice(0, MAX_OPTIONS);
}

const text = (v, max) => String(v ?? '').replace(/\r\n/g, '\n').trim().slice(0, max) || null;

// Validate a full panel definition. Returns { row } (DB columns, minus message/channel ids) or { error }.
function validate(body) {
  const mode = body.mode || 'select';
  if (!MODES.includes(mode)) return { error: 'Style must be "select" (dropdown) or "buttons"' };
  if (String(body.title ?? '').trim().length > 256) return { error: 'Title must be 256 characters or fewer' };
  if (String(body.description ?? '').trim().length > 4000) return { error: 'Text must be 4000 characters or fewer' };
  if (String(body.placeholder ?? '').trim().length > 150) return { error: 'Dropdown placeholder must be 150 characters or fewer' };
  if (String(body.footer ?? '').trim().length > 2048) return { error: 'Footer must be 2048 characters or fewer' };
  let color = body.color ? String(body.color).trim().replace(/^#?/, '#').toLowerCase() : null;
  if (color && !/^#[0-9a-f]{6}$/.test(color)) return { error: 'Colour must be a hex colour like #85a16b' };
  if (!Array.isArray(body.type_ids)) return { error: 'Pick the ticket types for this panel' };
  const known = new Set(getTypes().map((t) => t.id));
  const ids = [...new Set(body.type_ids.map(Number))];
  if (!ids.length) return { error: 'Pick at least one ticket type for this panel' };
  if (ids.some((id) => !known.has(id))) return { error: 'Unknown ticket type' };
  if (ids.length > MAX_OPTIONS) return { error: `A panel can hold at most ${MAX_OPTIONS} ticket types` };
  return {
    row: {
      title: text(body.title, 256),
      description: text(body.description, 4000),
      mode,
      type_ids: JSON.stringify(ids),
      placeholder: text(body.placeholder, 150),
      color,
      footer: text(body.footer, 2048),
      show_list: body.show_list === true || body.show_list === 1 ? 1 : 0,
    },
  };
}

module.exports = { MODES, MAX_OPTIONS, parse, typesOf, validate };
