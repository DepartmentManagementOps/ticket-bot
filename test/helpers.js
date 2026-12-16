// Shared test setup. Require this FIRST in every test file: it points the app at a throwaway database
// and fills in the environment the config module insists on.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ticket-bot-test-'));
Object.assign(process.env, {
  DB_PATH: path.join(dir, 'tickets.db'),
  BACKUP_DIR: path.join(dir, 'backups'),
  DISCORD_TOKEN: 'test-token',
  CLIENT_ID: '100000000000000001',
  CLIENT_SECRET: 'test-secret',
  GUILD_ID: '111111111111111111',
  SESSION_SECRET: 's'.repeat(32),
  PORT: '0',
  BASE_URL: 'http://localhost',
});
// Old .env settings must not leak in from the developer's shell.
for (const k of ['STAFF_ROLE_ID', 'TICKET_CATEGORY_ID', 'LOG_CHANNEL_ID', 'MAX_OPEN_PER_USER', 'BRAND_NAME', 'EMBED_COLOR', 'ASK_FOR_RATING', 'AUTO_CLOSE_HOURS', 'AUTO_CLOSE_GRACE_HOURS']) delete process.env[k];

process.on('exit', () => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } });

// IDs used across tests.
const ID = {
  guild: '111111111111111111',
  admin: '500000000000000001',
  modRole: '200000000000000001',
  person: '600000000000000001',
  rando: '600000000000000009',
  guest: '600000000000000005',
  opener: '700000000000000001',
  channel: '800000000000000001',
  logChannel: '400000000000000009',
};

// A signed cookie-session cookie (name "tk"), as the dashboard would set after Discord login.
function sessionCookie(user) {
  const val = Buffer.from(JSON.stringify({ user })).toString('base64');
  const sig = crypto.createHmac('sha1', process.env.SESSION_SECRET).update(`tk=${val}`).digest('base64')
    .replace(/\//g, '_').replace(/\+/g, '-').replace(/=+$/, '');
  return `tk=${val}; tk.sig=${sig}`;
}

module.exports = { dir, ID, sessionCookie };
