const bot = require('./bot');
const startWeb = require('./web');
const { db } = require('./db');

const server = startWeb(bot);
bot.start().catch((err) => {
  console.error('Discord login failed:', err.message);
  process.exit(1);
});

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
