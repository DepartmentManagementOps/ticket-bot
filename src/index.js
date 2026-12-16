const { version } = require('../package.json');
const bot = require('./bot');
const startWeb = require('./web');
const backup = require('./backup');
const roster = require('./roster');
const { db } = require('./db');

console.log(`Ticket bot v${version} on Node ${process.version}`);
const server = startWeb(bot);
backup.start();
roster.start();

// If Discord login fails, keep the dashboard up (it shows the reason) and try again every minute,
// instead of exiting and leaving a blank page in the browser.
async function login() {
  try {
    await bot.start();
    bot.status.error = null;
  } catch (err) {
    const hint = {
      TokenInvalid: 'DISCORD_TOKEN is wrong: Developer Portal → Bot → Reset Token, then update .env and restart.',
      DisallowedIntents: 'Turn on Message Content Intent: Developer Portal → Bot → Privileged Gateway Intents.',
    }[err.code] || 'Retrying in a minute.';
    bot.status.error = `${err.message}. ${hint}`;
    console.error(`Discord login failed: ${bot.status.error}`);
    setTimeout(login, 60_000).unref();
  }
}
login();

process.on('unhandledRejection', (err) => console.error('Unhandled rejection:', err));

// Clean shutdown (systemd / Docker stop): stop taking requests, log out of Discord, checkpoint the database.
let stopping = false;
function shutdown(sig) {
  if (stopping) return;
  stopping = true;
  console.log(`${sig} received, shutting down…`);
  server.close();
  server.closeAllConnections?.(); // live-update streams never end on their own
  bot.client.destroy().catch(() => {}).finally(() => {
    try { db.pragma('wal_checkpoint(TRUNCATE)'); db.close(); } catch { /* already closed */ }
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 5000).unref();
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
