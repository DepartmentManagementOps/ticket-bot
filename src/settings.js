// Bot settings that admins change at runtime on the dashboard (Settings → General).
// Stored in the database; .env only holds secrets and server/infrastructure values.
//
// Upgrading from a version that read these from .env: on first start, any of the old variables that are set are
// imported once, so behaviour does not change. After that the database is the source of truth.
const { db } = require('./db');
const bus = require('./bus');

const SNOWFLAKE = /^\d{17,20}$/;

// type: snowflake | int | bool | text | color
// null default = "not set" (falls back as described in `help`).
const DEFS = {
  staffRoleId:        { type: 'snowflake', default: null, env: 'STAFF_ROLE_ID', label: 'Head staff role', help: 'Sees and handles every ticket type. Leave empty for admins only.' },
  categoryId:         { type: 'snowflake', default: null, env: 'TICKET_CATEGORY_ID', label: 'Default ticket category', help: 'Used when a ticket type has no category of its own.' },
  logChannelId:       { type: 'snowflake', default: null, env: 'LOG_CHANNEL_ID', label: 'Log channel', help: 'Closed-ticket summaries and transcripts are posted here. Empty = no log.' },
  maxOpen:            { type: 'int', min: 1, max: 25, default: 1, env: 'MAX_OPEN_PER_USER', label: 'Open tickets per user' },
  brandName:          { type: 'text', max: 60, default: null, env: 'BRAND_NAME', label: 'Brand name', help: 'Shown on the dashboard, panels and transcripts. Empty = the server name.' },
  embedColor:         { type: 'color', default: '#85a16b', env: 'EMBED_COLOR', label: 'Embed colour' },
  ratings:            { type: 'bool', default: true, env: 'ASK_FOR_RATING', label: 'Ask for a rating when a ticket closes' },
  dmOnClose:          { type: 'bool', default: true, label: 'DM the opener a summary when a ticket closes' },
  dmTranscript:       { type: 'bool', default: false, label: 'Attach the transcript to that DM', help: 'Internal notes are never included.' },
  remindAfterMinutes: { type: 'int', min: 0, max: 1440, default: 0, label: 'Remind the team about unanswered tickets after (minutes)', help: '0 = off. Pings the type\'s roles and people once if nobody on staff has replied or claimed.' },
  channelNameTemplate:{ type: 'text', max: 60, default: '{type}-{number}', label: 'Ticket channel name', help: 'Placeholders: {type}, {number}, {user}. Must include {number}.',
    check: (v) => (v.includes('{number}') ? null : 'must include {number}') },
  closeDelaySeconds:  { type: 'int', min: 0, max: 60, default: 5, label: 'Seconds before a closed ticket channel is deleted' },
  autoCloseHours:     { type: 'int', min: 0, max: 720, default: 0, env: 'AUTO_CLOSE_HOURS', label: 'Inactivity warning after (hours)', help: '0 = never auto-close.' },
  autoCloseGraceHours:{ type: 'int', min: 1, max: 720, default: 24, env: 'AUTO_CLOSE_GRACE_HOURS', label: 'Close this many hours after the warning' },
  panelTitle:         { type: 'text', max: 256, default: 'Need help?', label: 'Default panel title' },
  panelDescription:   { type: 'text', max: 1000, default: 'Pick the option that fits best and a private ticket will be opened with the right team.', label: 'Default panel description' },
  welcomeMessage:     { type: 'text', max: 200, allowEmpty: true, default: 'A staff member will be with you shortly', label: 'Line shown under a new ticket' },
  rosterUrl:          { type: 'text', max: 200, default: null, label: 'Roster address', help: 'e.g. https://your-roster.pages.dev. Needs ROSTER_SECRET in .env (the same value as TICKETS_SECRET on the roster). Empty = off.',
    check: (v) => (/^https:\/\/[a-z0-9.-]+(:\d+)?(\/[\w./-]*)?$/i.test(v) || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(v) ? null : 'must be an https:// address') },
  rosterCard:         { type: 'bool', default: true, label: 'Post the opener\'s roster card in new tickets', help: 'Rank, roster, departments and LOA. The opener sees it too, so strikes and quota only show on the dashboard.' },
  hqDesk:             { type: 'bool', default: true, label: 'Handle tickets on HQ', help: 'While the roster is linked, staff use the Tickets desks on HQ, and this dashboard and its Discord links send them there.' },
  rosterStats:        { type: 'bool', default: true, label: 'Send staff ticket stats to the roster', help: 'Shown on each member\'s roster profile (Tickets tab). Updated every 15 minutes.' },
  defaultQuestion:    { type: 'text', max: 45, default: 'Describe your issue', label: 'Form question for types without their own questions' },
};

db.exec(`CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT)`);
const qGet = db.prepare('SELECT key, value FROM settings');
const qSet = db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
const qDel = db.prepare('DELETE FROM settings WHERE key = ?');

// Validate one value. Returns { value } or { error }. `undefined`/'' /null mean "reset to default".
function coerce(key, raw) {
  const d = DEFS[key];
  if (!d) return { error: `Unknown setting "${key}"` };
  if (raw === undefined || raw === null) return { value: undefined };
  if (raw === '' && !d.allowEmpty) return { value: undefined };
  switch (d.type) {
    case 'snowflake': {
      const v = String(raw).trim();
      return SNOWFLAKE.test(v) ? { value: v } : { error: `${d.label}: not a valid Discord ID` };
    }
    case 'int': {
      const v = Number(raw);
      if (!Number.isInteger(v) || v < d.min || v > d.max) return { error: `${d.label} must be a whole number from ${d.min} to ${d.max}` };
      return { value: v };
    }
    case 'bool':
      if (typeof raw === 'boolean') return { value: raw };
      if (['true', '1', 'yes', 'on'].includes(String(raw).toLowerCase())) return { value: true };
      if (['false', '0', 'no', 'off'].includes(String(raw).toLowerCase())) return { value: false };
      return { error: `${d.label} must be on or off` };
    case 'color': {
      const v = String(raw).trim().replace(/^#/, '');
      return /^[0-9a-f]{6}$/i.test(v) ? { value: `#${v.toLowerCase()}` } : { error: `${d.label} must be a hex colour like #85a16b` };
    }
    default: {
      const v = String(raw).trim();
      if (v.length > d.max) return { error: `${d.label} must be ${d.max} characters or fewer` };
      const bad = v && d.check?.(v);
      if (bad) return { error: `${d.label} ${bad}` };
      return { value: v || (d.allowEmpty ? '' : undefined) };
    }
  }
}

let cache = null;
function get() {
  if (!cache) {
    const stored = Object.fromEntries(qGet.all().map((r) => [r.key, r.value]));
    cache = {};
    for (const [key, d] of Object.entries(DEFS)) {
      let v = d.default;
      if (key in stored) { try { v = JSON.parse(stored[key]); } catch { /* keep default */ } }
      cache[key] = v;
    }
    Object.freeze(cache);
  }
  return cache;
}

// Apply a partial update. Every key is validated before anything is written.
function update(patch) {
  const writes = [];
  for (const [key, raw] of Object.entries(patch || {})) {
    const { value, error } = coerce(key, raw);
    if (error) return { error };
    writes.push([key, value]);
  }
  db.transaction(() => {
    for (const [key, value] of writes) {
      if (value === undefined) qDel.run(key);
      else qSet.run(key, JSON.stringify(value));
    }
  })();
  cache = null;
  if (writes.length) bus.emit('config', { keys: writes.map(([k]) => k) });
  return { values: get() };
}

const reset = (key) => update({ [key]: null });

// Public description of every setting, for the dashboard form.
function describe() {
  return Object.fromEntries(Object.entries(DEFS).map(([k, d]) => [k, { type: d.type, label: d.label, help: d.help || null, default: d.default, min: d.min, max: d.max, allowEmpty: !!d.allowEmpty }]));
}

// One-time import of the old .env settings.
(function importLegacyEnv() {
  if (db.prepare(`SELECT 1 FROM settings WHERE key = '_imported'`).get()) return;
  const patch = {};
  for (const [key, d] of Object.entries(DEFS)) {
    const raw = d.env && process.env[d.env];
    if (raw === undefined || raw === '') continue;
    const { value, error } = coerce(key, raw);
    if (error) console.warn(`Ignoring ${d.env} from .env: ${error}`);
    else if (value !== undefined) patch[key] = value;
  }
  // Old default brand name when BRAND_NAME was not set.
  if (!process.env.BRAND_NAME && db.prepare('SELECT 1 FROM tickets LIMIT 1').get()) patch.brandName = 'Repairs & Advancement';
  db.transaction(() => {
    for (const [k, v] of Object.entries(patch)) qSet.run(k, JSON.stringify(v));
    qSet.run('_imported', 'true');
  })();
  if (Object.keys(patch).length) console.log(`Imported settings from .env: ${Object.keys(patch).join(', ')}. Manage them on the dashboard (Settings) from now on.`);
})();

module.exports = { DEFS, get, update, reset, describe, coerce };
