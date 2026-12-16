// Database backups.
// - Daily: a consistent snapshot (SQLite online backup, safe while the bot runs) in BACKUP_DIR, newest BACKUP_KEEP kept.
// - On demand: admins can download a fresh snapshot from the dashboard (System tab).
const fs = require('fs');
const os = require('os');
const path = require('path');
const cfg = require('./config');
const { db } = require('./db');

const dir = path.resolve(cfg.backupDir || path.join(path.dirname(path.resolve(cfg.dbPath)), 'backups'));
const PREFIX = 'tickets-';
const day = (d = new Date()) => d.toISOString().slice(0, 10);
const last = { at: null, error: null };

function list() {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((f) => f.startsWith(PREFIX) && f.endsWith('.db')).sort().reverse()
    .map((name) => { const st = fs.statSync(path.join(dir, name)); return { name, size: st.size, at: st.mtimeMs }; });
}

// Write a snapshot to `file` (via a temp name, so a half-written file is never mistaken for a backup).
async function snapshot(file) {
  const tmp = `${file}.partial`;
  await db.backup(tmp);
  fs.renameSync(tmp, file);
  return file;
}

// Today's backup if it doesn't exist yet, then drop the oldest beyond the limit.
async function daily() {
  if (!cfg.backupKeep) return null;
  try {
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${PREFIX}${day()}.db`);
    if (!fs.existsSync(file)) {
      await snapshot(file);
      console.log(`Backup written: ${file}`);
    }
    for (const old of list().slice(cfg.backupKeep)) fs.rmSync(path.join(dir, old.name), { force: true });
    Object.assign(last, { at: Date.now(), error: null });
    return file;
  } catch (err) {
    Object.assign(last, { at: Date.now(), error: err.message });
    console.error('Backup failed:', err.message);
    return null;
  }
}

// A fresh snapshot in the temp folder, for download. The caller deletes it.
const forDownload = () => snapshot(path.join(os.tmpdir(), `ticket-bot-${process.pid}-${Date.now()}.db`));

function start() {
  if (!cfg.backupKeep) return;
  setTimeout(daily, 30_000).unref();
  setInterval(daily, 3 * 3600_000).unref(); // checks a few times a day; writes once per day
}

const status = () => ({ dir, keep: cfg.backupKeep, last: { ...last }, files: list() });

module.exports = { start, daily, forDownload, status, dir };
