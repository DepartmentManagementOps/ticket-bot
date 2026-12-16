const bot = require('./bot');
const startWeb = require('./web');

startWeb(bot);
bot.start().catch((err) => {
  console.error('Discord login failed:', err.message);
  process.exit(1);
});

process.on('unhandledRejection', (err) => console.error('Unhandled rejection:', err));
