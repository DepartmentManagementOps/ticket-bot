require('dotenv').config();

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

function color(key, def) {
  const v = String(process.env[key] || '').replace(/^#/, '');
  return /^[0-9a-f]{6}$/i.test(v) ? parseInt(v, 16) : def;
}

module.exports = {
  token: required('DISCORD_TOKEN'),
  clientId: required('CLIENT_ID'),
  clientSecret: required('CLIENT_SECRET'),
  guildId: required('GUILD_ID'),
  staffRoleId: required('STAFF_ROLE_ID'),
  categoryId: process.env.TICKET_CATEGORY_ID || null,
  logChannelId: process.env.LOG_CHANNEL_ID || null,
  maxOpen: num('MAX_OPEN_PER_USER', 1),
  port: num('PORT', 3000),
  baseUrl: (process.env.BASE_URL || 'http://localhost:3000').replace(/\/$/, ''),
  sessionSecret: required('SESSION_SECRET'),
  dbPath: process.env.DB_PATH || 'data/tickets.db',

  // Branding (dashboard title + Discord embed colour). Defaults follow the R&A register.
  brandName: process.env.BRAND_NAME || 'Repairs & Advancement',
  embedColor: color('EMBED_COLOR', 0x85a16b),

  // Inactivity: warn after AUTO_CLOSE_HOURS without a message, close AUTO_CLOSE_GRACE_HOURS later. 0 = off.
  autoCloseHours: num('AUTO_CLOSE_HOURS', 0),
  autoCloseGraceHours: num('AUTO_CLOSE_GRACE_HOURS', 24),
  // Ask the user to rate the support they got (DM with 1–5 buttons) when a ticket closes.
  ratings: process.env.ASK_FOR_RATING !== 'false',
};
