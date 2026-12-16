require('dotenv').config();

// Only secrets and server/infrastructure values live in .env.
// Everything about how the bot behaves (roles, channels, limits, branding, texts, ticket types) is set on the
// dashboard (Settings), and stored in the database — see src/settings.js.

function required(key) {
  const v = process.env[key];
  if (!v) {
    console.error(`Missing environment variable ${key} (see .env.example)`);
    process.exit(1);
  }
  return v;
}

const num = (key, def) => {
  const v = Number(process.env[key]);
  return Number.isFinite(v) && process.env[key] !== '' && process.env[key] !== undefined ? v : def;
};

// The session secret signs dashboard logins: a guessable one lets anyone forge an admin session.
const secret = process.env.SESSION_SECRET || '';
if (secret && (secret.length < 32 || /^change-?me$/i.test(secret))) {
  console.warn('Warning: SESSION_SECRET is short or a placeholder. Use a long random value, e.g. the output of\n'
    + "  node -e \"console.log(require('crypto').randomBytes(32).toString('hex'))\"");
}

module.exports = {
  token: required('DISCORD_TOKEN'),
  clientId: required('CLIENT_ID'),
  clientSecret: required('CLIENT_SECRET'),
  guildId: required('GUILD_ID'),
  port: num('PORT', 3000),
  baseUrl: (process.env.BASE_URL || 'http://localhost:3000').replace(/\/$/, ''),
  sessionSecret: required('SESSION_SECRET'),
  dbPath: process.env.DB_PATH || 'data/tickets.db',
  // Daily database backups: where, and how many days to keep (0 turns them off).
  backupDir: process.env.BACKUP_DIR || '',
  backupKeep: num('BACKUP_KEEP', 14),
  // Roster link: shared secret with the roster site (its TICKETS_SECRET). The roster's address is a dashboard setting.
  rosterSecret: process.env.ROSTER_SECRET || '',
};
