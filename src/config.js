require('dotenv').config();

// Only secrets and server/infrastructure values live in .env.
// Everything about how the bot behaves (roles, channels, limits, branding, texts, ticket types) is set on the
// dashboard (Settings) or with /setup in Discord, and stored in the database — see src/settings.js.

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

module.exports = {
  token: required('DISCORD_TOKEN'),
  clientId: required('CLIENT_ID'),
  clientSecret: required('CLIENT_SECRET'),
  guildId: required('GUILD_ID'),
  port: num('PORT', 3000),
  baseUrl: (process.env.BASE_URL || 'http://localhost:3000').replace(/\/$/, ''),
  sessionSecret: required('SESSION_SECRET'),
  dbPath: process.env.DB_PATH || 'data/tickets.db',
};
