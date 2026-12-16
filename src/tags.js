// Tags: short labels staff put on tickets ("Rank change", "Bug") to filter the list and report on them.
// Admins keep the list (HQ ▸ Ticket settings ▸ Tags); a ticket can only carry tags from it.
// Renaming a tag renames it on every ticket; removing one takes it off every ticket.
const { db, q } = require('./db');

const MAX_TAGS = 20;      // in the list
const MAX_NAME = 24;
const MAX_ON_TICKET = 5;

const qList = db.prepare('SELECT name FROM tags ORDER BY position, name COLLATE NOCASE');
const qClear = db.prepare('DELETE FROM tags');
const qInsert = db.prepare('INSERT INTO tags (name, position) VALUES (?, ?)');
const qTagged = db.prepare(`SELECT id, tags FROM tickets WHERE tags IS NOT NULL AND tags != '[]'`);

const list = () => qList.all().map((r) => r.name);
const clean = (v) => String(v ?? '').replace(/\s+/g, ' ').trim();
const lc = (v) => clean(v).toLowerCase();
const parse = (v) => { try { const a = JSON.parse(v || '[]'); return Array.isArray(a) ? a.map(String) : []; } catch { return []; } };

/** Replace the list. next: [{ name, was }] in order; `was` is the tag's old name (absent for a new tag).
 *  Returns { tags } or { error }. */
const save = db.transaction((next) => {
  if (!Array.isArray(next)) return { error: 'Send the list of tags' };
  if (next.length > MAX_TAGS) return { error: `At most ${MAX_TAGS} tags` };
  const before = list(), seen = new Set(), rows = [];
  for (const x of next) {
    const name = clean(x?.name);
    if (!name || name.length > MAX_NAME) return { error: `Tag names are 1–${MAX_NAME} characters` };
    if (seen.has(lc(name))) return { error: `"${name}" is in the list twice` };
    seen.add(lc(name));
    const was = before.find((b) => lc(b) === lc(x?.was ?? x?.name));   // a tag sent without `was` keeps its tickets if it already exists
    rows.push({ name, was: was || null });
  }
  // Old name → new name (or null: removed), for the tickets that carry it.
  const map = new Map(before.map((b) => [lc(b), null]));
  for (const r of rows) if (r.was) map.set(lc(r.was), r.name);
  const changed = before.some((b) => map.get(lc(b)) !== b);
  if (changed) {
    for (const t of qTagged.all()) {
      const tags = [...new Set(parse(t.tags).map((x) => (map.has(lc(x)) ? map.get(lc(x)) : x)).filter(Boolean))];
      const out = JSON.stringify(tags);
      if (out !== t.tags) q.setTags.run(out, t.id);
    }
  }
  qClear.run();
  rows.forEach((r, i) => qInsert.run(r.name, i));
  return { tags: list() };
});

/** The tags a ticket can carry from what was sent: names from the list (in its spelling), no repeats. */
function pick(raw) {
  const known = list();
  const out = [];
  for (const x of Array.isArray(raw) ? raw : []) {
    const k = known.find((n) => lc(n) === lc(x));
    if (k && !out.includes(k)) out.push(k);
  }
  return out.length > MAX_ON_TICKET ? null : out;
}

module.exports = { list, save, pick, parse, MAX_ON_TICKET };
