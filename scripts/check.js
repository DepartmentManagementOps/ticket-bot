#!/usr/bin/env node
// Pre-flight check: is this server (and your .env) ready to run the ticket bot?
// Usage: npm run check
require('dotenv').config();
const os = require('os');
const fs = require('fs');
const path = require('path');
const net = require('net');
const dns = require('dns').promises;

const tty = process.stdout.isTTY;
const C = tty ? { g: '\x1b[32m', y: '\x1b[33m', r: '\x1b[31m', d: '\x1b[2m', b: '\x1b[1m', x: '\x1b[0m' } : { g: '', y: '', r: '', d: '', b: '', x: '' };
const counts = { pass: 0, warn: 0, fail: 0 };
function report(level, name, detail, fix) {
  const tag = { pass: `${C.g}✔ PASS`, warn: `${C.y}! WARN`, fail: `${C.r}✘ FAIL` }[level];
  console.log(`${tag}${C.x}  ${name}${detail ? ` ${C.d}— ${detail}${C.x}` : ''}`);
  if (fix && level !== 'pass') console.log(`         ${C.d}↳${C.x} ${fix}`);
  counts[level]++;
}
const section = (t) => console.log(`\n${C.b}${t}${C.x}`);
const mb = (bytes) => `${Math.round(bytes / 1024 / 1024)} MB`;
const env = process.env;
const SNOWFLAKE = /^\d{17,20}$/;

async function discord(pathname, opts = {}) {
  const res = await fetch(`https://discord.com/api/v10${pathname}`, {
    ...opts,
    headers: { Authorization: `Bot ${env.DISCORD_TOKEN}`, ...(opts.headers || {}) },
    signal: AbortSignal.timeout(10_000),
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

function readMeminfo() {
  try {
    const txt = fs.readFileSync('/proc/meminfo', 'utf8');
    const get = (k) => Number((txt.match(new RegExp(`^${k}:\\s+(\\d+)`, 'm')) || [])[1] || 0) * 1024;
    return { total: get('MemTotal'), available: get('MemAvailable'), swap: get('SwapTotal') };
  } catch {
    return { total: os.totalmem(), available: os.freemem(), swap: null };
  }
}

// ---------------------------------------------------------------------------
async function checkServer() {
  section('Server');
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (major >= 20) report('pass', 'Node.js', `v${process.versions.node}`);
  else if (major > 18 || (major === 18 && minor >= 17)) report('warn', 'Node.js', `v${process.versions.node} works, but 20+ is recommended`, 'curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash - && sudo apt install -y nodejs');
  else report('fail', 'Node.js', `v${process.versions.node} is too old (need 18.17+)`, 'curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash - && sudo apt install -y nodejs');

  const arch = process.arch;
  report(['x64', 'arm64'].includes(arch) ? 'pass' : 'warn', 'CPU architecture', `${os.platform()} ${arch}${arch === 'arm64' ? ' (Ampere A1 / Arm — supported)' : ''}`,
    'Untested architecture; better-sqlite3 may need to compile from source (sudo apt install -y build-essential python3)');

  const cpus = os.cpus();
  report('pass', 'CPU', `${cpus.length} core(s)${cpus[0]?.model ? `, ${cpus[0].model.trim()}` : ''}`);

  const mem = readMeminfo();
  const memDetail = `${mb(mem.total)} total, ${mb(mem.available)} available${mem.swap !== null ? `, ${mb(mem.swap)} swap` : ''}`;
  if (mem.total < 600 * 1024 * 1024) report('fail', 'Memory', memDetail, 'At least ~1 GB RAM (or 512 MB + 1 GB swap) is needed');
  else if (mem.total < 1.5 * 1024 ** 3 && mem.swap === 0) report('warn', 'Memory', `${memDetail}. Fine for the bot, but add swap as a safety net on small servers`,
    'sudo fallocate -l 1G /swapfile && sudo chmod 600 /swapfile && sudo mkswap /swapfile && sudo swapon /swapfile && echo "/swapfile none swap sw 0 0" | sudo tee -a /etc/fstab');
  else if (mem.available < 150 * 1024 * 1024) report('warn', 'Memory', `${memDetail}. Very little free right now`, 'Check what else is running: top -o %MEM');
  else report('pass', 'Memory', `${memDetail}. Bot typically uses ~100–200 MB`);

  const dataDir = path.dirname(path.resolve(env.DB_PATH || 'data/tickets.db'));
  fs.mkdirSync(dataDir, { recursive: true });
  try {
    const st = fs.statfsSync(dataDir);
    const free = st.bavail * st.bsize;
    report(free < 100 * 1024 ** 2 ? 'fail' : free < 500 * 1024 ** 2 ? 'warn' : 'pass', 'Disk space', `${mb(free)} free in ${dataDir}`, 'Free up disk space or grow the boot volume');
  } catch { report('warn', 'Disk space', 'could not read (needs Node 18.15+)'); }
}

// ---------------------------------------------------------------------------
async function checkDatabase() {
  section('Database & speed');
  let Database;
  try {
    Database = require('better-sqlite3');
    report('pass', 'SQLite driver', 'better-sqlite3 loaded');
  } catch (err) {
    return report('fail', 'SQLite driver', err.message.split('\n')[0], 'Run: npm ci --omit=dev   (if it still fails: sudo apt install -y build-essential python3 && npm rebuild better-sqlite3)');
  }

  const file = path.join(path.dirname(path.resolve(env.DB_PATH || 'data/tickets.db')), `.check-${process.pid}.db`);
  try {
    const db = new Database(file);
    db.pragma('journal_mode = WAL');
    db.pragma('synchronous = NORMAL');
    db.exec('CREATE TABLE m (id INTEGER PRIMARY KEY, ticket INTEGER, body TEXT, ts INTEGER); CREATE INDEX i ON m (ticket, ts);');
    const ins = db.prepare('INSERT INTO m (ticket, body, ts) VALUES (?, ?, ?)');
    const text = 'x'.repeat(200);
    let t = performance.now();
    db.transaction(() => { for (let i = 0; i < 20000; i++) ins.run(i % 500, text, i); })();
    const writeMs = performance.now() - t;
    const sel = db.prepare('SELECT * FROM m WHERE ticket = ? ORDER BY ts LIMIT 100');
    t = performance.now();
    for (let i = 0; i < 2000; i++) sel.all(i % 500);
    const readMs = (performance.now() - t) / 2000;
    db.close();
    const verdict = writeMs < 1500 && readMs < 2 ? 'pass' : 'warn';
    report(verdict, 'Read/write speed', `20,000 messages written in ${Math.round(writeMs)} ms; ticket loads in ${readMs.toFixed(2)} ms`,
      'Slower than expected; the disk may be throttled. It will still work for small/medium servers.');
  } catch (err) {
    report('fail', 'Database write', err.message, `Make sure ${path.dirname(file)} is writable by this user`);
  } finally {
    for (const f of [file, `${file}-wal`, `${file}-shm`]) fs.rmSync(f, { force: true });
  }
}

// ---------------------------------------------------------------------------
async function checkConfig() {
  section('Configuration (.env)');
  if (!fs.existsSync('.env')) {
    report('fail', '.env file', 'not found in this folder', 'cp .env.example .env && nano .env');
    return false;
  }
  report('pass', '.env file', 'found');

  let ok = true;
  for (const k of ['DISCORD_TOKEN', 'CLIENT_ID', 'CLIENT_SECRET', 'GUILD_ID', 'SESSION_SECRET']) {
    const v = env[k];
    if (!v || /^your-|^role-id|^change-me$/.test(v)) { report('fail', k, 'missing or still the example value', 'Fill it in .env (see README)'); ok = false; }
  }
  for (const k of ['CLIENT_ID', 'GUILD_ID']) {
    if (env[k] && !SNOWFLAKE.test(env[k]) && !/^your-|^role-id/.test(env[k])) report('fail', k, `"${env[k]}" isn't a Discord ID`, 'Turn on Developer Mode in Discord, right-click → Copy ID');
  }
  if (env.SESSION_SECRET && env.SESSION_SECRET !== 'change-me' && env.SESSION_SECRET.length < 32) {
    report('warn', 'SESSION_SECRET', 'shorter than 32 characters', `Use: node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`);
  }
  if (ok) report('pass', 'Required values', 'all set');

  const base = env.BASE_URL || 'http://localhost:3000';
  let url;
  try { url = new URL(base); } catch { report('fail', 'BASE_URL', `"${base}" is not a valid URL`); return ok; }
  if (url.protocol === 'https:') report('pass', 'BASE_URL', base);
  else if (['localhost', '127.0.0.1'].includes(url.hostname)) report('warn', 'BASE_URL', `${base} (local only — fine for testing)`, 'Set it to https://yourname.duckdns.org for real use');
  else report('warn', 'BASE_URL', `${base} uses http`, 'Use https (Caddy sets this up automatically) so logins are secure');

  const port = Number(env.PORT || 3000);
  await new Promise((resolve) => {
    const srv = net.createServer().once('error', (err) => {
      report('warn', `Port ${port}`, err.code === 'EADDRINUSE' ? 'already in use — fine if the bot is already running' : err.message,
        'If the bot is not running: sudo lsof -i :' + port);
      resolve();
    }).once('listening', () => { srv.close(); report('pass', `Port ${port}`, 'free'); resolve(); }).listen(port, '127.0.0.1');
  });
  return ok;
}

// Settings saved on the dashboard, read-only. Falls back to old .env values before first start.
function botSettings() {
  const out = { staffRoleId: env.STAFF_ROLE_ID || null, categoryId: env.TICKET_CATEGORY_ID || null, logChannelId: env.LOG_CHANNEL_ID || null, types: 0 };
  const file = env.DB_PATH || 'data/tickets.db';
  if (!fs.existsSync(file)) return out;
  try {
    const Database = require('better-sqlite3');
    const db = new Database(file, { readonly: true, fileMustExist: true });
    try {
      for (const r of db.prepare(`SELECT key, value FROM settings WHERE key IN ('staffRoleId', 'categoryId', 'logChannelId')`).all()) out[r.key] = JSON.parse(r.value);
      if (db.prepare(`SELECT 1 FROM settings WHERE key = '_imported'`).get()) {
        for (const k of ['staffRoleId', 'categoryId', 'logChannelId']) if (!db.prepare('SELECT 1 FROM settings WHERE key = ?').get(k)) out[k] = null;
      }
    } catch { /* older database without a settings table */ }
    try { out.types = db.prepare('SELECT COUNT(*) AS n FROM ticket_types').get().n; } catch { /* none */ }
    db.close();
  } catch { /* unreadable: keep .env values */ }
  return out;
}

// ---------------------------------------------------------------------------
async function checkDiscord() {
  section('Discord');
  let me;
  try {
    me = await discord('/users/@me');
  } catch (err) {
    return report('fail', 'Reach Discord', err.message, 'This server cannot reach discord.com — check outbound internet/DNS');
  }
  if (me.status === 401) return report('fail', 'Bot token', 'rejected by Discord', 'Developer Portal → Bot → Reset Token, paste into DISCORD_TOKEN');
  if (me.status !== 200) return report('fail', 'Bot token', `HTTP ${me.status}`);
  report('pass', 'Bot token', `logged in as ${me.body.username}`);

  const app = await discord('/applications/@me');
  if (app.status === 200) {
    if (app.body.id !== env.CLIENT_ID) report('fail', 'CLIENT_ID', `doesn't match this bot (expected ${app.body.id})`, `Set CLIENT_ID=${app.body.id}`);
    else report('pass', 'CLIENT_ID', 'matches the bot');
    const flags = app.body.flags || 0;
    const content = (flags & (1 << 18)) || (flags & (1 << 19));
    report(content ? 'pass' : 'fail', 'Message Content intent', content ? 'enabled' : 'disabled — the bot cannot save ticket messages',
      'Developer Portal → Bot → Privileged Gateway Intents → turn on Message Content Intent');
  }

  // OAuth2 client secret (used for dashboard login)
  try {
    const r = await fetch('https://discord.com/api/v10/oauth2/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Authorization: `Basic ${Buffer.from(`${env.CLIENT_ID}:${env.CLIENT_SECRET}`).toString('base64')}` },
      body: new URLSearchParams({ grant_type: 'client_credentials', scope: 'identify' }),
      signal: AbortSignal.timeout(10_000),
    });
    report(r.ok ? 'pass' : 'fail', 'CLIENT_SECRET', r.ok ? 'valid' : `rejected (HTTP ${r.status})`, 'Developer Portal → OAuth2 → Reset Secret, paste into CLIENT_SECRET');
  } catch (err) { report('warn', 'CLIENT_SECRET', `could not test: ${err.message}`); }
  report('warn', 'OAuth2 redirect', `can't be checked automatically`, `Make sure ${(env.BASE_URL || 'http://localhost:3000').replace(/\/$/, '')}/auth/callback is listed under OAuth2 → Redirects`);

  const guild = await discord(`/guilds/${env.GUILD_ID}`);
  const invite = `https://discord.com/oauth2/authorize?client_id=${me.body.id}&scope=bot+applications.commands&permissions=268553232`;
  if (guild.status !== 200) return report('fail', 'Server (GUILD_ID)', 'bot is not in this server, or the ID is wrong', `Invite it: ${invite}`);
  report('pass', 'Server (GUILD_ID)', guild.body.name);

  const roles = guild.body.roles || [];
  const bot = botSettings();
  if (!bot.staffRoleId) report('warn', 'Head staff role', 'not set — only admins and per-type roles handle tickets', 'Dashboard → Settings → General');
  else {
    const staff = roles.find((r) => r.id === bot.staffRoleId);
    report(staff ? 'pass' : 'fail', 'Head staff role', staff ? `@${staff.name}` : 'the saved head staff role was deleted', 'Pick another on the dashboard → Settings → General');
  }
  report(bot.types ? 'pass' : 'warn', 'Ticket types', bot.types ? `${bot.types} set up` : 'none yet', 'Dashboard → Settings → Ticket types');

  const member = await discord(`/guilds/${env.GUILD_ID}/members/${me.body.id}`);
  if (member.status === 200) {
    const everyone = roles.find((r) => r.id === env.GUILD_ID);
    let perms = BigInt(everyone?.permissions || 0);
    for (const rid of member.body.roles) perms |= BigInt(roles.find((r) => r.id === rid)?.permissions || 0);
    const need = { 'View Channels': 1n << 10n, 'Send Messages': 1n << 11n, 'Embed Links': 1n << 14n, 'Attach Files': 1n << 15n, 'Read Message History': 1n << 16n, 'Manage Channels': 1n << 4n, 'Manage Roles': 1n << 28n };
    const admin = (perms & 8n) === 8n;
    const missing = admin ? [] : Object.entries(need).filter(([, bit]) => (perms & bit) !== bit).map(([n]) => n);
    report(missing.length ? 'fail' : 'pass', 'Bot permissions', missing.length ? `missing: ${missing.join(', ')}` : admin ? 'Administrator' : 'all required permissions',
      `Give the bot's role these permissions, or re-invite: ${invite}`);
  }

  for (const [k, label, type] of [['categoryId', 'Default ticket category', 4], ['logChannelId', 'Log channel', 0]]) {
    if (!bot[k]) continue;
    const ch = await discord(`/channels/${bot[k]}`);
    if (ch.status !== 200) report('fail', label, `the saved ${label.toLowerCase()} was deleted or the bot can't see it`, 'Pick another on the dashboard → Settings → General');
    else if (type === 4 && ch.body.type !== 4) report('fail', label, `#${ch.body.name} is not a category`);
    else report('pass', label, ch.body.name);
  }
}

// ---------------------------------------------------------------------------
async function checkDomain() {
  const base = env.BASE_URL;
  if (!base) return;
  let url;
  try { url = new URL(base); } catch { return; }
  if (['localhost', '127.0.0.1'].includes(url.hostname) || net.isIP(url.hostname)) return;

  section(`Domain (${url.hostname})`);
  let ips = [];
  try {
    ips = (await dns.lookup(url.hostname, { all: true, family: 4 })).map((a) => a.address);
    report('pass', 'DNS', `resolves to ${ips.join(', ')}`);
  } catch {
    return report('fail', 'DNS', `${url.hostname} does not resolve`, 'Create it at duckdns.org and set it to this server\'s public IP');
  }

  try {
    const myIp = (await (await fetch('https://api.ipify.org', { signal: AbortSignal.timeout(8000) })).text()).trim();
    report(ips.includes(myIp) ? 'pass' : 'fail', 'Points at this server', ips.includes(myIp) ? `yes (${myIp})` : `no — this server is ${myIp}`,
      `On duckdns.org set the IP for your subdomain to ${myIp}`);
  } catch { report('warn', 'Points at this server', 'could not detect this server\'s public IP'); }

  try {
    const r = await fetch(`${base.replace(/\/$/, '')}/api/me`, { signal: AbortSignal.timeout(10_000) });
    if (r.status === 401) report('pass', 'Dashboard reachable', `${base} is online with HTTPS`);
    else report('warn', 'Dashboard reachable', `got HTTP ${r.status}`, 'Is the bot running? sudo systemctl status ticket-bot');
  } catch (err) {
    report('warn', 'Dashboard reachable', `${err.cause?.code || err.message}`,
      'Start the bot and Caddy, and open ports 80 + 443 in the Oracle Security List AND with iptables (see README)');
  }
}

// DMO Roster link (optional): ROSTER_SECRET in .env, the address in Settings → Roster.
async function checkRoster() {
  const secret = env.ROSTER_SECRET || '';
  let url = '';
  try {
    const Database = require('better-sqlite3');
    const db = new Database(env.DB_PATH || 'data/tickets.db', { readonly: true, fileMustExist: true });
    const row = db.prepare("SELECT value FROM settings WHERE key = 'rosterUrl'").get();
    db.close();
    url = row ? String(JSON.parse(row.value) || '') : '';
  } catch { /* no database yet */ }
  if (!secret && !url) return;
  section('DMO Roster link');
  if (secret.length < 32) return report('fail', 'ROSTER_SECRET', secret ? 'shorter than 32 characters' : 'not set', 'Add ROSTER_SECRET to .env (openssl rand -hex 32) and the same value as TICKETS_SECRET on the roster');
  report('pass', 'ROSTER_SECRET', 'set');
  if (!url) return report('warn', 'Roster address', 'not set', 'Dashboard → Settings → Roster');
  const crypto = require('crypto');
  const pathQ = '/api/tickets/directory';
  const ts = Math.floor(Date.now() / 1000);
  const sig = crypto.createHmac('sha256', secret).update(`${ts}.GET.${pathQ}.${crypto.createHash('sha256').update('').digest('hex')}`).digest('hex');
  try {
    const r = await fetch(url.replace(/\/+$/, '') + pathQ, { headers: { 'X-Tickets-Timestamp': String(ts), 'X-Tickets-Signature': sig }, signal: AbortSignal.timeout(15_000) });
    const out = await r.json().catch(() => null);
    if (r.ok && out?.ok) report('pass', 'Roster reachable', `${url} · ${out.members.length} linked members`);
    else if (r.status === 404) report('fail', 'Roster reachable', `${url} answered 404`, 'Set TICKETS_SECRET on the roster (Cloudflare → the roster → Settings → Variables and Secrets) and redeploy it');
    else if (r.status === 403) report('fail', 'Roster reachable', 'signature refused', 'ROSTER_SECRET must equal the roster\'s TICKETS_SECRET, and this server\'s clock must be right (timedatectl)');
    else report('fail', 'Roster reachable', `HTTP ${r.status}${out?.error ? `: ${out.error}` : ''}`);
  } catch (err) {
    report('fail', 'Roster reachable', err.cause?.code || err.message, 'Check the roster address in Settings → Roster');
  }
}

// ---------------------------------------------------------------------------
(async () => {
  console.log(`${C.b}Ticket bot pre-flight check${C.x}  ${C.d}${os.hostname()} · ${new Date().toISOString()}${C.x}`);
  await checkServer();
  await checkDatabase();
  const configOk = await checkConfig();
  if (configOk) await checkDiscord();
  else { section('Discord'); report('warn', 'Skipped', 'fix the .env values above first'); }
  await checkDomain();
  await checkRoster();

  console.log(`\n${C.b}Result:${C.x} ${C.g}${counts.pass} passed${C.x}, ${C.y}${counts.warn} warnings${C.x}, ${C.r}${counts.fail} failed${C.x}`);
  console.log(counts.fail ? `${C.r}Fix the failed items above, then run this again.${C.x}` : `${C.g}This server is ready. Start it with: npm start${C.x}`);
  process.exit(counts.fail ? 1 : 0);
})();
