require('dotenv').config();

function required(key) {
  const v = process.env[key];
  if (!v) {
    console.error(`Missing environment variable ${key} (see .env.example)`);
    process.exit(1);
  }
  return v;
}

module.exports = {
  token: required('DISCORD_TOKEN'),
  clientId: required('CLIENT_ID'),
  clientSecret: required('CLIENT_SECRET'),
  guildId: required('GUILD_ID'),
  staffRoleId: required('STAFF_ROLE_ID'),
  categoryId: process.env.TICKET_CATEGORY_ID || null,
  logChannelId: process.env.LOG_CHANNEL_ID || null,
  maxOpen: Number(process.env.MAX_OPEN_PER_USER || 1),
  port: Number(process.env.PORT || 3000),
  baseUrl: (process.env.BASE_URL || 'http://localhost:3000').replace(/\/$/, ''),
  sessionSecret: required('SESSION_SECRET'),
  dbPath: process.env.DB_PATH || 'data/tickets.db',
};
