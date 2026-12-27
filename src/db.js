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

-- Saved replies staff can insert from the dashboard or send with the Saved reply button in a ticket.
CREATE TABLE IF NOT EXISTS snippets (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  name        TEXT NOT NULL UNIQUE COLLATE NOCASE,
  content     TEXT NOT NULL,
  updated_by  TEXT,
  updated_at  INTEGER NOT NULL
);

-- Labels staff put on tickets, in the order admins set (src/tags.js).
CREATE TABLE IF NOT EXISTS tags (
  name        TEXT PRIMARY KEY COLLATE NOCASE,
  position    INTEGER NOT NULL DEFAULT 0
);

-- Users who may not open tickets.
CREATE TABLE IF NOT EXISTS blacklist (
  user_id     TEXT PRIMARY KEY,
  user_name   TEXT,
  reason      TEXT,
  added_by    TEXT,
  created_at  INTEGER NOT NULL
);
`);

// ---- Migrations (older databases are upgraded in place) ----
function addColumns(table, cols) {
  const have = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name));
  for (const [name, def] of Object.entries(cols)) if (!have.has(name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${def}`);
}
addColumns('tickets', {
  type_id: 'INTEGER',
  type_name: 'TEXT',
  priority: "TEXT NOT NULL DEFAULT 'normal'",
  first_response_at: 'INTEGER',
  closed_by_id: 'TEXT',
  claimed_at: 'INTEGER',
  rating: 'INTEGER',
  rated_at: 'INTEGER',
  stale_warned_at: 'INTEGER',
  answers: 'TEXT', // JSON [{q, a}] from the opening form
  reminded_at: 'INTEGER', // when the team was reminded about this unanswered ticket
  tags: 'TEXT',           // JSON [name…]: labels from the tag list (src/tags.js)
  // [DMO change] Close requests (src/closerequest.js): staff asked the opener if it's sorted, and haven't had an answer yet.
  close_requested_at: 'INTEGER',
  close_requested_by: 'TEXT',
  close_request_msg: 'TEXT', // the question's Discord message, so its buttons come off once it's settled
  // [DMO change] Whose turn it is (src/turn.js): 'staff' or 'member', and since when. NULL reads as 'staff'.
  turn: 'TEXT',
  turn_at: 'INTEGER',
  due_reminded_at: 'INTEGER',  // when staff were pinged that this turn is past the type's reply target (src/targets.js)
  stage: 'TEXT',               // received, review, decision or decided, on types with stages (src/stages.js)
  stage_at: 'INTEGER',
  rating_comment: 'TEXT',      // what the opener said went wrong after a low rating (src/ratingcomment.js)
});
addColumns('messages', {
  is_note: 'INTEGER NOT NULL DEFAULT 0', // internal staff note: dashboard only, never sent to Discord
  edited_at: 'INTEGER',
  deleted: 'INTEGER NOT NULL DEFAULT 0',
});
addColumns('ticket_types', {
  questions: 'TEXT', // JSON [{label, style, required, placeholder}] — extra form fields
  user_ids: "TEXT NOT NULL DEFAULT '[]'", // JSON [userId…]: specific people who get these tickets (besides roles)
  log_channel_id: 'TEXT',                 // transcripts of this type go here (else the default log channel)
  roster_rule: 'TEXT',                    // JSON {minRank, rosters, depts, ping}: roster members who also get these tickets (src/roster.js)
  intro_title: 'TEXT',                    // opening message: a heading above the pings ("Executive Management Report")
  // [DMO change] Staff should reply within this many hours of their turn starting (NULL: no target); tickets go through stages.
  reply_hours: 'INTEGER',
  stages: 'INTEGER NOT NULL DEFAULT 0',
  intro_message: 'TEXT',                  // opening message: what the bot says first, in a box under it ({user}, {staff}, {subject}, {number}, {type})
});
// Panels: each has its own look and its own set of ticket types.
addColumns('panels', {
  mode: "TEXT NOT NULL DEFAULT 'buttons'", // 'select' (dropdown) or 'buttons'
  type_ids: 'TEXT',                          // JSON [typeId…] in display order; NULL = every enabled type (old panels)
  placeholder: 'TEXT',                       // dropdown placeholder
  color: 'TEXT',                             // '#rrggbb'; NULL = embed colour setting
  footer: 'TEXT',
  show_list: 'INTEGER NOT NULL DEFAULT 1',   // append "emoji Name — description" lines to the text
  created_at: 'INTEGER',
  notice: 'TEXT',            // [DMO change] a known issue shown on the panel (src/notice.js), and when it comes off (NULL: by hand)
  notice_until: 'INTEGER',
});
db.exec(`
CREATE INDEX IF NOT EXISTS idx_tickets_type    ON tickets (guild_id, type_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_tickets_created ON tickets (guild_id, created_at);
CREATE INDEX IF NOT EXISTS idx_tickets_closed  ON tickets (guild_id, closed_at);
CREATE INDEX IF NOT EXISTS idx_messages_author ON messages (author_id, created_at);
`);

const PRIORITIES = ['low', 'normal', 'high', 'urgent'];

const q = {
  insertTicket: db.prepare(`
    INSERT INTO tickets (guild_id, user_id, user_name, user_avatar, subject, type_id, type_name, answers, created_at, last_activity)
    VALUES (@guild_id, @user_id, @user_name, @user_avatar, @subject, @type_id, @type_name, @answers, @created_at, @created_at)`),
  setChannel: db.prepare(`UPDATE tickets SET channel_id = ? WHERE id = ?`),
  deleteTicket: db.prepare(`DELETE FROM tickets WHERE id = ?`),
  getTicket: db.prepare(`SELECT * FROM tickets WHERE id = ?`),
  openTickets: db.prepare(`SELECT id, channel_id, user_id, type_id FROM tickets WHERE guild_id = ? AND status = 'open'`),
  countOpenByUser: db.prepare(`SELECT COUNT(*) AS n FROM tickets WHERE guild_id = ? AND user_id = ? AND status = 'open'`),
  userHistory: db.prepare(`
    SELECT COUNT(*) AS total, COALESCE(SUM(status = 'open'), 0) AS open, ROUND(AVG(rating), 2) AS avg_rating
    FROM tickets WHERE guild_id = ? AND user_id = ?`),
  claim: db.prepare(`
    UPDATE tickets SET claimed_by = @claimed_by, claimed_by_name = @claimed_by_name, claimed_at = @at
    WHERE id = @id AND status = 'open' AND (claimed_by IS NULL OR @force = 1)`),
  unclaim: db.prepare(`UPDATE tickets SET claimed_by = NULL, claimed_by_name = NULL, claimed_at = NULL WHERE id = ? AND status = 'open' AND claimed_by IS NOT NULL`),
  setPriority: db.prepare(`UPDATE tickets SET priority = ? WHERE id = ? AND status = 'open'`),
  setSubject: db.prepare(`UPDATE tickets SET subject = ? WHERE id = ?`),
  setType: db.prepare(`UPDATE tickets SET type_id = @type_id, type_name = @type_name WHERE id = @id AND status = 'open'`),
  setFirstResponse: db.prepare(`UPDATE tickets SET first_response_at = ? WHERE id = ? AND first_response_at IS NULL`),
  setStaleWarned: db.prepare(`UPDATE tickets SET stale_warned_at = ? WHERE id = ?`),
  remindCandidates: db.prepare(`
    SELECT * FROM tickets WHERE guild_id = ? AND status = 'open' AND first_response_at IS NULL AND claimed_by IS NULL
      AND reminded_at IS NULL AND created_at < ?`),
  setReminded: db.prepare(`UPDATE tickets SET reminded_at = ? WHERE id = ?`),
  staleCandidates: db.prepare(`SELECT * FROM tickets WHERE guild_id = ? AND status = 'open' AND last_activity < ?`),
  rate: db.prepare(`UPDATE tickets SET rating = ?, rated_at = ? WHERE id = ? AND user_id = ? AND status = 'closed' AND rating IS NULL`),
  // Back to open after a close: the close details and rating go (it can be closed and rated again).
  reopen: db.prepare(`
    UPDATE tickets SET status = 'open', closed_at = NULL, closed_by = NULL, closed_by_id = NULL, close_reason = NULL,
      rating = NULL, rated_at = NULL, stale_warned_at = NULL, last_activity = @at
    WHERE id = @id AND status = 'closed'`),
  setTags: db.prepare(`UPDATE tickets SET tags = ? WHERE id = ?`),
  close: db.prepare(`
    UPDATE tickets SET status = 'closed', closed_at = @closed_at, closed_by = @closed_by, closed_by_id = @closed_by_id, close_reason = @close_reason
    WHERE id = @id AND status = 'open'`),
  insertMessage: db.prepare(`
    INSERT OR IGNORE INTO messages
      (id, ticket_id, author_id, author_name, author_avatar, content, attachments, is_staff, via_web, is_note, created_at)
    VALUES
      (@id, @ticket_id, @author_id, @author_name, @author_avatar, @content, @attachments, @is_staff, @via_web, @is_note, @created_at)`),
  // Human messages count as activity (inactivity timer resets); system lines and notes only bump the counter.
  bumpTicket: db.prepare(`UPDATE tickets SET last_activity = ?, stale_warned_at = NULL, message_count = message_count + 1 WHERE id = ?`),
  // [DMO change] Hands the turn over; the time stays when it's already theirs, so a second message doesn't restart the wait.
  setTurn: db.prepare(`UPDATE tickets SET turn = @turn, turn_at = @at, due_reminded_at = NULL, stale_warned_at = NULL
    WHERE id = @id AND (turn IS NULL OR turn != @turn)`),
  bumpCount: db.prepare(`UPDATE tickets SET message_count = message_count + 1 WHERE id = ?`),
  getMessage: db.prepare(`SELECT * FROM messages WHERE id = ?`),
  editMessage: db.prepare(`UPDATE messages SET content = ?, edited_at = ? WHERE id = ?`),
  deleteMessage: db.prepare(`UPDATE messages SET deleted = 1 WHERE id = ?`),
  messages: db.prepare(`
    SELECT * FROM messages WHERE rowid IN (SELECT rowid FROM messages WHERE ticket_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 2000)
    ORDER BY created_at ASC, rowid ASC`),   // [DMO change] rowid: two in the same millisecond keep the order they were written

  // types
  listTypes: db.prepare(`SELECT * FROM ticket_types ORDER BY position, id`),
  insertType: db.prepare(`
    INSERT INTO ticket_types (name, emoji, description, role_ids, user_ids, roster_rule, category_id, log_channel_id, style, enabled, questions, intro_title, intro_message, reply_hours, stages, position)
    VALUES (@name, @emoji, @description, @role_ids, @user_ids, @roster_rule, @category_id, @log_channel_id, @style, @enabled, @questions, @intro_title, @intro_message, @reply_hours, @stages,
            (SELECT COALESCE(MAX(position), 0) + 1 FROM ticket_types))`),
  updateType: db.prepare(`
    UPDATE ticket_types SET name = @name, emoji = @emoji, description = @description, role_ids = @role_ids, user_ids = @user_ids, roster_rule = @roster_rule,
      category_id = @category_id, log_channel_id = @log_channel_id, style = @style, enabled = @enabled, questions = @questions,
      intro_title = @intro_title, intro_message = @intro_message, reply_hours = @reply_hours, stages = @stages WHERE id = @id`),
  setTypePosition: db.prepare(`UPDATE ticket_types SET position = ? WHERE id = ?`),
  deleteType: db.prepare(`DELETE FROM ticket_types WHERE id = ?`),

  // panels
  listPanels: db.prepare(`SELECT * FROM panels ORDER BY created_at, rowid`),
  getPanel: db.prepare(`SELECT * FROM panels WHERE message_id = ?`),
  insertPanel: db.prepare(`
    INSERT INTO panels (message_id, channel_id, title, description, mode, type_ids, placeholder, color, footer, show_list, created_at)
    VALUES (@message_id, @channel_id, @title, @description, @mode, @type_ids, @placeholder, @color, @footer, @show_list, @created_at)`),
  updatePanel: db.prepare(`
    UPDATE panels SET title = @title, description = @description, mode = @mode, type_ids = @type_ids, placeholder = @placeholder,
      color = @color, footer = @footer, show_list = @show_list WHERE message_id = @message_id`),
  deletePanel: db.prepare(`DELETE FROM panels WHERE message_id = ?`),

  // snippets
  listSnippets: db.prepare(`SELECT * FROM snippets ORDER BY name COLLATE NOCASE`),
  getSnippet: db.prepare(`SELECT * FROM snippets WHERE id = ?`),
  snippetByName: db.prepare(`SELECT * FROM snippets WHERE name = ? COLLATE NOCASE`),
  insertSnippet: db.prepare(`INSERT INTO snippets (name, content, updated_by, updated_at) VALUES (@name, @content, @updated_by, @updated_at)`),
  updateSnippet: db.prepare(`UPDATE snippets SET name = @name, content = @content, updated_by = @updated_by, updated_at = @updated_at WHERE id = @id`),
  deleteSnippet: db.prepare(`DELETE FROM snippets WHERE id = ?`),

  // blacklist
  listBlacklist: db.prepare(`SELECT * FROM blacklist ORDER BY created_at DESC`),
  getBlacklist: db.prepare(`SELECT * FROM blacklist WHERE user_id = ?`),
  addBlacklist: db.prepare(`
    INSERT INTO blacklist (user_id, user_name, reason, added_by, created_at) VALUES (@user_id, @user_name, @reason, @added_by, @created_at)
    ON CONFLICT(user_id) DO UPDATE SET reason = excluded.reason, added_by = excluded.added_by, user_name = excluded.user_name`),
  removeBlacklist: db.prepare(`DELETE FROM blacklist WHERE user_id = ?`),
};

// Insert a message and bump the ticket's counters in one transaction.
const addMessage = db.transaction((row) => {
  const info = q.insertMessage.run({ is_note: 0, ...row });
  if (info.changes) {
    if (row.author_id && !row.is_note) {
      q.bumpTicket.run(row.created_at, row.ticket_id);
      // [DMO change] A reply from staff makes it the member's turn; anything from the opener or someone added makes it staff's.
      const staffReply = row.is_staff && row.author_id !== q.getTicket.get(row.ticket_id)?.user_id;
      q.setTurn.run({ id: row.ticket_id, turn: staffReply ? 'member' : 'staff', at: row.created_at });
    } else q.bumpCount.run(row.ticket_id);
  }
  return info.changes > 0;
});

// Types are read constantly (access checks) and change rarely: keep them in memory.
let typesCache = null;
function parseQuestions(s) {
  try { const v = JSON.parse(s || 'null'); return Array.isArray(v) ? v : null; } catch { return null; }
}
function parseRule(s) {
  try { const v = JSON.parse(s || 'null'); return v && typeof v === 'object' ? { minRank: null, rosters: [], depts: [], ping: false, ...v } : null; } catch { return null; }
}
function getTypes() {
  if (!typesCache) {
    typesCache = q.listTypes.all().map((t) => ({
      ...t, role_ids: JSON.parse(t.role_ids || '[]'), user_ids: JSON.parse(t.user_ids || '[]'), roster_rule: parseRule(t.roster_rule), enabled: !!t.enabled, stages: !!t.stages, questions: parseQuestions(t.questions),
    }));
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

module.exports = { db, q, addMessage, prep, getTypes, getType, invalidateTypes, PRIORITIES };
