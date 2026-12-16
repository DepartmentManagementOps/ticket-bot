// Shared event bus: the bot emits ticket/message events, the web server pushes them to browsers.
const { EventEmitter } = require('events');
const bus = new EventEmitter();
bus.setMaxListeners(0);
module.exports = bus;
