const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');
const cfg = require('./config');

fs.mkdirSync(path.dirname(path.resolve(cfg.dbPath)), { recursive: true });
const db = new Database(cfg.dbPath);

// WAL + NORMAL sync = fast concurrent reads while the bot writes.
db.pragma('journal_mode = WAL');
db.pragma('synchronous = NORMAL');
db.pragma('foreign_keys = ON');

db.exec(`
CREATE TABLE IF NOT EXISTS tickets (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  guild_id        TEXT NOT NULL,
  channel_id      TEXT UNIQUE,
  user_id         TEXT NOT NULL,
  user_name       TEXT,
  user_avatar     TEXT,
  subject         TEXT,
  status          TEXT NOT NULL DEFAULT 'open',
  claimed_by      TEXT,
  claimed_by_name TEXT,
  created_at      INTEGER NOT NULL,
  last_activity   INTEGER,
  message_count   INTEGER NOT NULL DEFAULT 0,
  closed_at       INTEGER,
  closed_by       TEXT,
  close_reason    TEXT
);
CREATE INDEX IF NOT EXISTS idx_tickets_status ON tickets (guild_id, status, id DESC);
CREATE INDEX IF NOT EXISTS idx_tickets_user   ON tickets (user_id, id DESC);

CREATE TABLE IF NOT EXISTS messages (
  id            TEXT PRIMARY KEY,
  ticket_id     INTEGER NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  author_id     TEXT,
  author_name   TEXT,
  author_avatar TEXT,
  content       TEXT,
  attachments   TEXT,
  is_staff      INTEGER NOT NULL DEFAULT 0,
  via_web       INTEGER NOT NULL DEFAULT 0,
  created_at    INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_messages_ticket ON messages (ticket_id, created_at);

-- Ticket types: each gets its own panel button, handling roles and (optional) category.
CREATE TABLE IF NOT EXISTS ticket_types (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  name        TEXT NOT NULL,
  emoji       TEXT,
  description TEXT,
  role_ids    TEXT NOT NULL DEFAULT '[]',
  category_id TEXT,
  style       TEXT NOT NULL DEFAULT 'Primary',
  position    INTEGER NOT NULL DEFAULT 0,
  enabled     INTEGER NOT NULL DEFAULT 1
);

-- Panel messages the bot has posted, so they can be updated when types change.
CREATE TABLE IF NOT EXISTS panels (
  message_id  TEXT PRIMARY KEY,
  channel_id  TEXT NOT NULL,
  title       TEXT,
  description TEXT
);
`);

// ---- Migrations for databases created by v1 ----
const ticketCols = new Set(db.prepare('PRAGMA table_info(tickets)').all().map((c) => c.name));
if (!ticketCols.has('type_id')) db.exec('ALTER TABLE tickets ADD COLUMN type_id INTEGER');
if (!ticketCols.has('type_name')) db.exec('ALTER TABLE tickets ADD COLUMN type_name TEXT');
db.exec('CREATE INDEX IF NOT EXISTS idx_tickets_type ON tickets (guild_id, type_id, id DESC)');

// Seed one type on first run so the panel works out of the box.
if (db.prepare('SELECT COUNT(*) AS n FROM ticket_types').get().n === 0) {
  db.prepare(`INSERT INTO ticket_types (name, emoji, description, role_ids) VALUES (?, ?, ?, ?)`)
    .run('General Support', '🎫', 'Questions and general help', JSON.stringify([cfg.staffRoleId]));
}

const q = {
  insertTicket: db.prepare(`
    INSERT INTO tickets (guild_id, user_id, user_name, user_avatar, subject, type_id, type_name, created_at, last_activity)
    VALUES (@guild_id, @user_id, @user_name, @user_avatar, @subject, @type_id, @type_name, @created_at, @created_at)`),
  setChannel: db.prepare(`UPDATE tickets SET channel_id = ? WHERE id = ?`),
  deleteTicket: db.prepare(`DELETE FROM tickets WHERE id = ?`),
  getTicket: db.prepare(`SELECT * FROM tickets WHERE id = ?`),
  openTickets: db.prepare(`SELECT id, channel_id, user_id, type_id FROM tickets WHERE guild_id = ? AND status = 'open'`),
  countOpenByUser: db.prepare(`SELECT COUNT(*) AS n FROM tickets WHERE guild_id = ? AND user_id = ? AND status = 'open'`),
  claim: db.prepare(`UPDATE tickets SET claimed_by = @claimed_by, claimed_by_name = @claimed_by_name WHERE id = @id AND status = 'open'`),
  close: db.prepare(`
    UPDATE tickets SET status = 'closed', closed_at = @closed_at, closed_by = @closed_by, close_reason = @close_reason
    WHERE id = @id AND status = 'open'`),
  insertMessage: db.prepare(`
    INSERT OR IGNORE INTO messages
      (id, ticket_id, author_id, author_name, author_avatar, content, attachments, is_staff, via_web, created_at)
    VALUES
      (@id, @ticket_id, @author_id, @author_name, @author_avatar, @content, @attachments, @is_staff, @via_web, @created_at)`),
  bumpTicket: db.prepare(`UPDATE tickets SET last_activity = ?, message_count = message_count + 1 WHERE id = ?`),
  messages: db.prepare(`
    SELECT * FROM (SELECT * FROM messages WHERE ticket_id = ? ORDER BY created_at DESC LIMIT 2000)
    ORDER BY created_at ASC`),

  // types
  listTypes: db.prepare(`SELECT * FROM ticket_types ORDER BY position, id`),
  insertType: db.prepare(`
    INSERT INTO ticket_types (name, emoji, description, role_ids, category_id, style, enabled, position)
    VALUES (@name, @emoji, @description, @role_ids, @category_id, @style, @enabled,
            (SELECT COALESCE(MAX(position), 0) + 1 FROM ticket_types))`),
  updateType: db.prepare(`
    UPDATE ticket_types SET name = @name, emoji = @emoji, description = @description, role_ids = @role_ids,
      category_id = @category_id, style = @style, enabled = @enabled WHERE id = @id`),
  setTypePosition: db.prepare(`UPDATE ticket_types SET position = ? WHERE id = ?`),
  deleteType: db.prepare(`DELETE FROM ticket_types WHERE id = ?`),

  // panels
  listPanels: db.prepare(`SELECT * FROM panels`),
  insertPanel: db.prepare(`INSERT INTO panels (message_id, channel_id, title, description) VALUES (@message_id, @channel_id, @title, @description)`),
  deletePanel: db.prepare(`DELETE FROM panels WHERE message_id = ?`),
};

// Insert a message and bump the ticket's counters in one transaction.
const addMessage = db.transaction((row) => {
  const info = q.insertMessage.run(row);
  if (info.changes) q.bumpTicket.run(row.created_at, row.ticket_id);
  return info.changes > 0;
});

// Types are read constantly (access checks) and change rarely: keep them in memory.
let typesCache = null;
function getTypes() {
  if (!typesCache) {
    typesCache = q.listTypes.all().map((t) => ({ ...t, role_ids: JSON.parse(t.role_ids || '[]'), enabled: !!t.enabled }));
  }
  return typesCache;
}
const getType = (id) => getTypes().find((t) => t.id === Number(id)) || null;
const invalidateTypes = () => { typesCache = null; };

// Small cache of prepared statements for dynamic list queries.
const stmtCache = new Map();
function prep(sql) {
  let s = stmtCache.get(sql);
  if (!s) stmtCache.set(sql, (s = db.prepare(sql)));
  return s;
}

module.exports = { db, q, addMessage, prep, getTypes, getType, invalidateTypes };
