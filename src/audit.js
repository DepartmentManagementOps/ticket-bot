// Audit log: a record of every change made in Settings (who, what, when), shown on the dashboard's System tab.
const { db } = require('./db');

db.exec(`
CREATE TABLE IF NOT EXISTS audit_log (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  at         INTEGER NOT NULL,
  actor_id   TEXT,
  actor_name TEXT,
  action     TEXT NOT NULL,   -- e.g. settings.update, type.create, panel.delete
  target     TEXT,            -- human-readable name of what changed
  detail     TEXT             -- JSON with the specifics (changed fields, old → new values)
);
CREATE INDEX IF NOT EXISTS idx_audit_at ON audit_log (id DESC);
`);

const KEEP = 5000; // newest entries kept
const qInsert = db.prepare('INSERT INTO audit_log (at, actor_id, actor_name, action, target, detail) VALUES (?, ?, ?, ?, ?, ?)');
const qPrune = db.prepare('DELETE FROM audit_log WHERE id <= (SELECT id FROM audit_log ORDER BY id DESC LIMIT 1 OFFSET ?)');
const qList = db.prepare('SELECT * FROM audit_log WHERE id < ? ORDER BY id DESC LIMIT ?');
let writes = 0;

function record(actor, action, target = null, detail = null) {
  qInsert.run(Date.now(), actor?.id || null, actor?.name || 'System', action, target == null ? null : String(target).slice(0, 200),
    detail == null ? null : JSON.stringify(detail).slice(0, 4000));
  if (++writes % 100 === 0) qPrune.run(KEEP);
}

function list({ before = Number.MAX_SAFE_INTEGER, limit = 50 } = {}) {
  return qList.all(before, Math.min(Math.max(limit, 1), 200)).map((r) => ({ ...r, detail: r.detail ? JSON.parse(r.detail) : null }));
}

// { key: [old, new] } for the keys whose values differ.
function diff(before, after, keys = Object.keys(after || {})) {
  const out = {};
  for (const k of keys) {
    const a = before?.[k]; const b = after?.[k];
    if (JSON.stringify(a ?? null) !== JSON.stringify(b ?? null)) out[k] = [a ?? null, b ?? null];
  }
  return out;
}

module.exports = { record, list, diff };
