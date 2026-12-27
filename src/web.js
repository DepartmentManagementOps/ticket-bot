const path = require('path');
const crypto = require('crypto');
const express = require('express');
const compression = require('compression');
const cookieSession = require('cookie-session');
const cfg = require('./config');
const bus = require('./bus');
const access = require('./access');
const settings = require('./settings');
const types = require('./types');
const panels = require('./panels');
const { db, q, prep, getTypes, getType, PRIORITIES } = require('./db');
const { renderTranscript } = require('./transcript');
const audit = require('./audit');
const backup = require('./backup');
const roster = require('./roster');
const hq = require('./hq');
const tags = require('./tags');
const desk = require('./desk');   // [DMO change] what HQ's desk needs on each ticket
const targets = require('./targets');   // [DMO change] reply targets: due sort, overdue filter and counts
const fs = require('fs');
const { version } = require('../package.json');
const STARTED = Date.now();

const SNOWFLAKE = /^\d{17,20}$/;
const PRIORITY_RANK = `CASE priority WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 WHEN 'normal' THEN 2 ELSE 3 END`;

const parseAtt = (m) => ({ ...m, attachments: typeof m.attachments === 'string' ? JSON.parse(m.attachments || '[]') : m.attachments || [] });
const parseTicket = (t) => (t ? { ...t, answers: t.answers ? JSON.parse(t.answers) : null, tags: tags.parse(t.tags), ...desk.extras(t) } : t);   // [DMO change] desk.extras

module.exports = function startWeb(bot) {
  const app = express();
  app.set('trust proxy', 1);
  app.disable('x-powered-by');

  // Gzip everything except the live event stream (compression would buffer it).
  app.use(compression({ filter: (req, res) => req.path !== '/api/events' && compression.filter(req, res) }));
  // The raw body is kept for HQ's signed calls (src/hq.js).
  // Replies with files (HQ sends them base64 in JSON: up to 8 MB of files) get a bigger allowance than the rest.
  const keepRaw = (req, res, buf) => { req.rawBody = buf; };
  const jsonSmall = express.json({ limit: '32kb', verify: keepRaw });
  const jsonFiles = express.json({ limit: '12mb', verify: keepRaw });
  app.use((req, res, next) => (req.method === 'POST' && /^\/api\/tickets\/\d+\/messages$/.test(req.path) ? jsonFiles : jsonSmall)(req, res, next));
  app.use(cookieSession({
    name: 'tk', keys: [cfg.sessionSecret], maxAge: 7 * 24 * 3600 * 1000,
    httpOnly: true, sameSite: 'lax',
  }));
  // Secure cookies only over HTTPS: lets you also open the dashboard at http://localhost while BASE_URL is https
  // (cookie-session refuses to set a secure cookie on a plain-http request, which broke logins).
  app.use((req, res, next) => { if (req.sessionOptions) req.sessionOptions.secure = req.secure; next(); });
  app.use((req, res, next) => {
    res.set({
      'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'same-origin',
      ...(req.secure ? { 'Strict-Transport-Security': 'max-age=15552000' } : {}),
      'Content-Security-Policy': "default-src 'self'; img-src 'self' https: data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; font-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    });
    next();
  });

  // For uptime monitors and systemd/Docker health checks: 503 if the database is unusable.
  app.get('/healthz', (req, res) => {
    let dbOk = true;
    try { db.prepare('SELECT 1').get(); } catch { dbOk = false; }
    res.status(dbOk ? 200 : 503).json({ ok: dbOk, version, uptime: Math.round((Date.now() - STARTED) / 1000), db: dbOk, discord: bot.isReady(), discordError: bot.status?.error || null });
  });
  app.get('/api/config', (req, res) => res.json({ brandName: bot.brandName(), discord: bot.isReady(), discordError: bot.status?.error || null, hqDesk: hq.retired() ? hq.deskUrl() : null }));

  // ---------- Discord OAuth2 login ----------
  const redirectUri = `${cfg.baseUrl}/auth/callback`;

  app.get('/auth/login', (req, res) => {
    const state = crypto.randomBytes(16).toString('hex');
    req.session.state = state;
    const p = new URLSearchParams({ client_id: cfg.clientId, redirect_uri: redirectUri, response_type: 'code', scope: 'identify', state });
    res.redirect(`https://discord.com/oauth2/authorize?${p}`);
  });

  app.get('/auth/callback', async (req, res) => {
    const { code, state } = req.query;
    if (!code || !state || state !== req.session.state) {
      return res.status(400).send('Login expired. <a href="/auth/login">Try again</a>');
    }
    req.session.state = null;
    try {
      const tokenRes = await fetch('https://discord.com/api/oauth2/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ client_id: cfg.clientId, client_secret: cfg.clientSecret, grant_type: 'authorization_code', code, redirect_uri: redirectUri }),
      });
      if (!tokenRes.ok) return res.status(400).send('Discord login failed. <a href="/auth/login">Try again</a>');
      const { access_token } = await tokenRes.json();
      const u = await (await fetch('https://discord.com/api/users/@me', { headers: { Authorization: `Bearer ${access_token}` } })).json();
      req.session.user = {
        id: u.id,
        name: u.global_name || u.username,
        avatar: u.avatar
          ? `https://cdn.discordapp.com/avatars/${u.id}/${u.avatar}.png?size=64`
          : `https://cdn.discordapp.com/embed/avatars/${Number((BigInt(u.id) >> 22n) % 6n)}.png`,
      };
      // Staff handle tickets on HQ while it is the desk; admins and openers stay here (src/hq.js).
      if (hq.retired() && hq.sendToHq(await bot.getAccess(u.id))) return res.redirect(hq.deskUrl());
      res.redirect('/');
    } catch (err) {
      console.error('OAuth error:', err.message);
      res.status(502).send('Could not reach Discord. <a href="/auth/login">Try again</a>');
    }
  });

  // ---------- Middleware ----------
  async function auth(req, res, next) {
    // HQ's desk, for the staff member signed in there (src/hq.js).
    const fromHq = hq.verify(req);
    if (fromHq === false) return res.status(403).json({ error: 'Bad HQ signature' });
    if (fromHq) {
      if (!fromHq.id && req.method !== 'GET') return res.status(403).json({ error: 'Link your HQ account to your Discord account to handle tickets' });
      req.user = { id: fromHq.id, name: fromHq.name, avatar: fromHq.avatar };
      req.hq = fromHq;
      req.access = await hq.accessFor(fromHq, bot);
      req.isStaff = access.isStaff(req.access);
      return next();
    }
    const user = req.session?.user;
    if (!user) return res.status(401).json({ error: 'Not logged in' });
    req.user = user;
    req.access = await bot.getAccess(user.id);
    req.isStaff = access.isStaff(req.access);
    // While HQ is the desk, staff use it; Discord admins (the fallback) and openers (their own tickets) stay here.
    if (hq.sendToHq(req.access)) return res.status(403).json({ error: 'Tickets are handled on HQ', hq: hq.deskUrl() });
    next();
  }
  const admin = (req, res, next) => (req.access.admin ? next() : res.status(403).json({ error: 'Requires Manage Server permission' }));
  const staff = (req, res, next) => (req.isStaff ? next() : res.status(403).json({ error: 'Staff only' }));
  // CSRF guard: browsers can't send this header cross-site without CORS preflight.
  const csrf = (req, res, next) => (req.get('x-requested-with') === 'fetch' ? next() : res.status(403).json({ error: 'Bad request' }));

  const log = (req, action, target, detail) => {
    try { audit.record(req.user, action, target, detail && Object.keys(detail).length ? detail : null); } catch (err) { console.error('Audit write failed:', err.message); }
  };

  // Per-user write limit: 40 actions a minute is plenty for a human, and stops a stuck script.
  const buckets = new Map();
  function limit(req, res, next) {
    const now = Date.now();
    const b = buckets.get(req.user.id) || { n: 0, reset: now + 60_000 };
    if (now > b.reset) { b.n = 0; b.reset = now + 60_000; }
    b.n += 1;
    buckets.set(req.user.id, b);
    if (b.n > 40) return res.status(429).json({ error: 'Slow down a little and try again in a moment' });
    next();
  }
  setInterval(() => { const now = Date.now(); for (const [k, b] of buckets) if (now > b.reset) buckets.delete(k); }, 5 * 60_000).unref();

  function loadTicket(req, res, next) {
    const t = q.getTicket.get(Number(req.params.id));
    const canHandle = !!t && access.canHandle(req.access, t);
    if (!t || t.guild_id !== cfg.guildId || (!canHandle && t.user_id !== req.user.id)) {
      return res.status(404).json({ error: 'Ticket not found' });
    }
    req.ticket = t;
    req.canHandle = canHandle;
    next();
  }
  const handler = (req, res, next) => (req.canHandle ? next() : res.status(403).json({ error: 'You do not handle this ticket type' }));
  const openOnly = (req, res, next) => (req.ticket.status === 'open' ? next() : res.status(400).json({ error: 'Ticket is closed' }));
  const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

  // Files sent with a reply: [{ name, data: base64 }] → [{ name, data: Buffer }], or an error message.
  function readFiles(raw) {
    if (raw === undefined || raw === null) return [];
    if (!Array.isArray(raw) || raw.length > 4) return 'Up to 4 files at a time';
    let total = 0;
    const out = [];
    for (const f of raw) {
      const name = String(f?.name || '').replace(/[\\/:*?"<>|\x00-\x1f]+/g, '_').trim().slice(-100);
      const data = typeof f?.data === 'string' && /^[A-Za-z0-9+/]*={0,2}$/.test(f.data) ? Buffer.from(f.data, 'base64') : null;
      if (!name || !data || !data.length) return 'A file is empty or unreadable';
      total += data.length;
      out.push({ name, data });
    }
    return total > 8 * 1024 * 1024 ? 'Files can be 8 MB at most, together' : out;
  }

  // SQL fragment limiting tickets to what this user may see.
  function scope(req, p, col = '') {
    const ids = access.typeIds(req.access);
    if (ids === null) return '1=1';
    p.uid = req.user.id;
    return ids.length ? `(${col}user_id = @uid OR ${col}type_id IN (${ids.map(Number).join(',')}))` : `${col}user_id = @uid`;
  }

  // ---------- Account & tickets ----------
  app.post('/auth/logout', csrf, (req, res) => { req.session = null; res.json({ ok: true }); });

  app.get('/api/me', auth, (req, res) => res.json({
    ...req.user,
    isStaff: req.isStaff,
    isAdmin: req.access.admin,
    allTypes: req.access.all,
    typeIds: access.typeIds(req.access),
    brandName: bot.brandName(),
    features: desk.FEATURES,   // [DMO change] what this version can do, so HQ hides the rest
  }));

  // Public-ish type list (names/emojis) for filters and badges.
  app.get('/api/types', auth, (req, res) => {
    res.json({ types: getTypes().map((t) => ({ id: t.id, name: t.name, emoji: t.emoji, enabled: t.enabled, reply_hours: t.reply_hours, stages: t.stages })) });   // [DMO change] target, stages
  });

  app.get('/api/stats', auth, staff, (req, res) => {
    const p = { guild: cfg.guildId, since: Date.now() - 864e5, week: Date.now() - 7 * 864e5 };
    const where = scope(req, p);
    res.json(prep(`
      SELECT
        COALESCE(SUM(status = 'open'), 0)                                        AS open,
        COALESCE(SUM(status = 'open' AND claimed_by IS NULL), 0)                 AS unclaimed,
        COALESCE(SUM(status = 'open' AND first_response_at IS NULL), 0)          AS unanswered,
        COALESCE(SUM(status = 'open' AND (turn IS NULL OR turn = 'staff')), 0)   AS needs_reply,   -- [DMO change] staff's turn (src/turn.js)
        COALESCE(SUM(status = 'open' AND priority IN ('high', 'urgent')), 0)     AS urgent,
        COALESCE(SUM(status = 'closed' AND closed_at > @since), 0)               AS closed24h,
        AVG(CASE WHEN created_at > @week AND first_response_at IS NOT NULL THEN first_response_at - created_at END) AS frt7d,
        COUNT(*)                                                                 AS total
      FROM tickets WHERE guild_id = @guild AND ${where}`).get(p));
  });

  // Staff home: what needs attention right now, my queue, workload, recent activity and a 14-day trend.
  app.get('/api/overview', auth, staff, (req, res) => {
    const now = Date.now();
    const dayStart = new Date(); dayStart.setHours(0, 0, 0, 0);
    const p = { guild: cfg.guildId, me: req.user.id, today: dayStart.getTime(), week: now - 7 * 864e5, from: now - 14 * 864e5 };
    const where = `guild_id = @guild AND ${scope(req, p)}`;
    const k = prep(`
      SELECT
        COALESCE(SUM(status = 'open'), 0) AS open,
        COALESCE(SUM(status = 'open' AND claimed_by IS NULL), 0) AS unclaimed,
        COALESCE(SUM(status = 'open' AND first_response_at IS NULL), 0) AS unanswered,
        COALESCE(SUM(status = 'open' AND (turn IS NULL OR turn = 'staff')), 0) AS needsReply,   -- [DMO change] src/turn.js
        COALESCE(SUM(status = 'open' AND turn = 'member'), 0) AS withMember,
        COALESCE(SUM(status = 'open' AND claimed_by = @me), 0) AS mine,
        COALESCE(SUM(created_at >= @today), 0) AS openedToday,
        COALESCE(SUM(status = 'closed' AND closed_at >= @today), 0) AS closedToday,
        AVG(CASE WHEN created_at > @week AND first_response_at IS NOT NULL THEN first_response_at - created_at END) AS frt7d,
        AVG(CASE WHEN rated_at > @week THEN rating END) AS rating7d,
        MIN(CASE WHEN status = 'open' AND first_response_at IS NULL THEN created_at END) AS oldestWaiting,
        COALESCE(SUM(${targets.OVERDUE}), 0) AS overdue
      FROM tickets WHERE ${where}`).get({ ...p, now });   // [DMO change] overdue
    const cols = 'id, subject, user_name, user_avatar, type_id, type_name, priority, claimed_by, claimed_by_name, created_at, last_activity, first_response_at, message_count, status';
    // Needs attention: urgent/high first, then the longest-waiting tickets nobody has answered.
    const attention = prep(`SELECT ${cols} FROM tickets WHERE ${where} AND status = 'open'
      AND (priority IN ('urgent', 'high') OR first_response_at IS NULL)
      ORDER BY ${PRIORITY_RANK}, COALESCE(first_response_at, 0) ASC, created_at ASC LIMIT 6`).all(p);
    const mine = prep(`SELECT ${cols} FROM tickets WHERE ${where} AND status = 'open' AND claimed_by = @me
      ORDER BY ${PRIORITY_RANK}, last_activity DESC LIMIT 6`).all(p);
    const workload = prep(`SELECT claimed_by AS id, MAX(claimed_by_name) AS name, COUNT(*) AS n FROM tickets
      WHERE ${where} AND status = 'open' AND claimed_by IS NOT NULL GROUP BY claimed_by ORDER BY n DESC LIMIT 8`).all(p);
    const activity = prep(`
      SELECT m.ticket_id, m.author_name, m.author_avatar, m.is_staff, m.content, m.created_at, t.subject
      FROM messages m JOIN tickets t ON t.id = m.ticket_id
      WHERE t.guild_id = @guild AND ${scope(req, p, 't.')} AND m.is_note = 0 AND m.deleted = 0 AND m.author_id IS NOT NULL
      ORDER BY m.created_at DESC LIMIT 8`).all(p);
    const perDay = new Map(prep(`SELECT CAST((created_at - @from) / 86400000 AS INTEGER) AS d, COUNT(*) AS n FROM tickets
      WHERE ${where} AND created_at >= @from GROUP BY d`).all(p).map((r) => [r.d, r.n]));
    const trend = Array.from({ length: 14 }, (_, i) => perDay.get(i) || 0);
    res.json({ kpi: k, attention, mine, workload, activity: activity.map((a) => ({ ...a, content: String(a.content || '').slice(0, 160) })), trend, remindAfterMinutes: settings.get().remindAfterMinutes });
  });

  // Spreadsheet of tickets opened in the period (Analytics → Export CSV).
  app.get('/api/analytics/export.csv', auth, staff, (req, res) => {
    const days = Math.min(Math.max(Number(req.query.days) || 30, 1), 365);
    const p = { guild: cfg.guildId, from: Date.now() - days * 864e5 };
    const where = [`guild_id = @guild`, scope(req, p), 'created_at >= @from'];
    if (req.query.type) { where.push('type_id = @type'); p.type = Number(req.query.type); }
    if (req.query.tag) { where.push(`EXISTS (SELECT 1 FROM json_each(COALESCE(tickets.tags, '[]')) WHERE value = @tag COLLATE NOCASE)`); p.tag = String(req.query.tag).slice(0, 40); }
    const rows = prep(`SELECT * FROM tickets WHERE ${where.join(' AND ')} ORDER BY id`).all(p);
    const iso = (ts) => (ts ? new Date(ts).toISOString() : '');
    const mins = (a, b) => (a && b ? Math.round((b - a) / 60000) : '');
    // Quote every cell; neutralise spreadsheet formulas in user-supplied text.
    const cell = (v) => { let x = String(v ?? ''); if (/^[=+\-@\t\r]/.test(x)) x = `'${x}`; return `"${x.replace(/"/g, '""')}"`; };
    const head = ['Ticket', 'Type', 'Subject', 'Opened by', 'Opened by ID', 'Status', 'Priority', 'Opened', 'First response (min)', 'Claimed by', 'Closed', 'Closed by', 'Time to close (min)', 'Close reason', 'Rating', 'Messages', 'Tags', 'Rating comment'];   // [DMO change] the last one
    const lines = rows.map((t) => [t.id, t.type_name, t.subject, t.user_name, t.user_id, t.status, t.priority, iso(t.created_at), mins(t.created_at, t.first_response_at),
      t.claimed_by_name, iso(t.closed_at), t.closed_by, mins(t.created_at, t.closed_at), t.close_reason, t.rating, t.message_count, tags.parse(t.tags).join(', '), t.rating_comment].map(cell).join(','));
    res.set('Content-Type', 'text/csv; charset=utf-8');
    res.set('Content-Disposition', `attachment; filename="tickets-${new Date().toISOString().slice(0, 10)}-${days}d.csv"`);
    res.send(`﻿${[head.map(cell).join(','), ...lines].join('\r\n')}\r\n`);
  });

  app.get('/api/tickets', auth, (req, res) => {
    const status = String(req.query.status || 'open');
    const search = String(req.query.q || '').trim().slice(0, 100);
    const limitN = Math.min(Number(req.query.limit) || 50, 100);
    const offset = Math.max(Number(req.query.offset) || 0, 0);
    const p = { guild: cfg.guildId, limit: limitN, offset };
    const where = ['guild_id = @guild', scope(req, p)];
    if (status === 'open' || status === 'closed') { where.push('status = @status'); p.status = status; }
    if (status === 'unclaimed') where.push(`status = 'open' AND claimed_by IS NULL`);
    if (status === 'mine') { where.push(`status = 'open' AND claimed_by = @me`); p.me = req.user.id; }
    if (status === 'staff' || status === 'member') where.push(status === 'staff' ? `status = 'open' AND (turn IS NULL OR turn = 'staff')` : `status = 'open' AND turn = 'member'`);   // [DMO change] by turn (src/turn.js)
    if (status === 'overdue') { where.push(targets.OVERDUE); p.now = Date.now(); }   // [DMO change] open and past the reply target
    if (req.query.type) { where.push('type_id = @type'); p.type = Number(req.query.type); }
    if (PRIORITIES.includes(req.query.priority)) { where.push('priority = @prio'); p.prio = req.query.priority; }
    if (req.query.tag) { where.push(`EXISTS (SELECT 1 FROM json_each(COALESCE(tickets.tags, '[]')) WHERE value = @tag COLLATE NOCASE)`); p.tag = String(req.query.tag).slice(0, 40); }
    const stageWhere = require('./stages').where(req.query.stage, p); if (stageWhere) where.push(stageWhere);   // [DMO change] ?stage=
    if (search) {
      const inMessages = search.length >= 3
        ? ` OR EXISTS (SELECT 1 FROM messages m WHERE m.ticket_id = tickets.id AND m.is_note = 0 AND m.content LIKE @s ESCAPE '\\')`
        : '';
      where.push(`(subject LIKE @s ESCAPE '\\' OR user_name LIKE @s ESCAPE '\\' OR claimed_by_name LIKE @s ESCAPE '\\' OR id = @num OR user_id = @raw${inMessages})`);
      p.s = `%${search.replace(/[\\%_]/g, '\\$&')}%`;
      p.raw = search;
      p.num = Number(search.replace(/^#/, '')) || -1;
    }
    const order = {
      newest: 'id DESC',
      oldest: 'id ASC',
      activity: 'last_activity DESC, id DESC',
      priority: `${PRIORITY_RANK}, id DESC`,
      due: targets.SORT,   // [DMO change] soonest reply due first, nothing due last
    }[req.query.sort] || 'id DESC';
    const rows = prep(`SELECT * FROM tickets WHERE ${where.join(' AND ')} ORDER BY ${order} LIMIT @limit OFFSET @offset`).all(p);
    res.json({ tickets: rows.map(parseTicket), hasMore: rows.length === limitN });
  });

  app.get('/api/tickets/:id', auth, loadTicket, (req, res) => {
    const messages = q.messages.all(req.ticket.id).filter((m) => req.canHandle || !m.is_note).map(parseAtt);
    const out = { ticket: parseTicket(req.ticket), messages, canHandle: req.canHandle };
    if (req.canHandle) {
      out.history = q.userHistory.get(cfg.guildId, req.ticket.user_id);
      out.blacklisted = !!q.getBlacklist.get(req.ticket.user_id);
      // The opener's roster entry (staff only): null when they are not on it; omitted when the roster link is off.
      if (roster.configured()) out.roster = { member: roster.get(req.ticket.user_id) };
      out.recent = prep(`SELECT id, subject, status, type_name, created_at, rating FROM tickets
        WHERE guild_id = ? AND user_id = ? AND id != ? ORDER BY id DESC LIMIT 5`).all(cfg.guildId, req.ticket.user_id, req.ticket.id);
    }
    res.json(out);
  });

  app.get('/api/tickets/:id/transcript.html', auth, loadTicket, (req, res) => {
    const html = renderTranscript(req.ticket, q.messages.all(req.ticket.id), { includeNotes: req.canHandle, brand: bot.brandName() });
    res.set({ 'Content-Type': 'text/html; charset=utf-8', 'Content-Disposition': `attachment; filename="ticket-${String(req.ticket.id).padStart(4, '0')}.html"` });
    res.send(html);
  });

  app.post('/api/tickets/:id/messages', csrf, auth, limit, loadTicket, handler, openOnly, wrap(async (req, res) => {
    const content = String(req.body?.content || '').trim();
    const files = readFiles(req.body?.files);
    if (typeof files === 'string') return res.status(400).json({ error: files });
    const max = req.body?.note ? 2000 : bot.REPLY_MAX || 2000;   // a reply keeps room for the "replying from" line
    if (content.length > max || (!content && !files.length)) return res.status(400).json({ error: `Message must be 1–${max} characters` });
    if (req.body?.note) {
      if (files.length) return res.status(400).json({ error: 'Notes can’t carry files' });
      return res.json({ message: parseAtt(bot.addNote(req.ticket.id, req.user, content)) });
    }
    try {
      const msg = await bot.sendFromWeb(req.ticket.id, req.user, content, files, req.hq ? 'HQ' : 'the dashboard');
      res.json({ message: parseAtt(msg) });
    } catch (err) {
      res.status(502).json({ error: `Discord error: ${err.message}` });
    }
  }));

  app.post('/api/tickets/:id/claim', csrf, auth, limit, loadTicket, handler, openOnly, wrap(async (req, res) => {
    if (req.ticket.user_id === req.user.id) return res.status(403).json({ error: 'You opened this ticket, so someone else on the team has to handle it' });   // [DMO change]
    const ok = await bot.claimTicket(req.ticket.id, req.user, { force: !!req.body?.force });
    res.status(ok ? 200 : 409).json(ok ? { ok } : { error: 'Someone already claimed this ticket' });
  }));

  app.post('/api/tickets/:id/unclaim', csrf, auth, limit, loadTicket, handler, openOnly, wrap(async (req, res) => {
    const ok = await bot.unclaimTicket(req.ticket.id, req.user);
    res.status(ok ? 200 : 400).json(ok ? { ok } : { error: 'Not claimed' });
  }));

  app.post('/api/tickets/:id/priority', csrf, auth, limit, loadTicket, handler, openOnly, wrap(async (req, res) => {
    if (!PRIORITIES.includes(req.body?.priority)) return res.status(400).json({ error: 'Unknown priority' });
    await bot.setPriority(req.ticket.id, req.user, req.body.priority);
    res.json({ ok: true });
  }));

  app.post('/api/tickets/:id/rename', csrf, auth, limit, loadTicket, handler, wrap(async (req, res) => {
    const subject = String(req.body?.subject || '').trim();
    if (!subject || subject.length > 100) return res.status(400).json({ error: 'Subject must be 1–100 characters' });
    await bot.renameTicket(req.ticket.id, req.user, subject);
    res.json({ ok: true });
  }));

  app.post('/api/tickets/:id/transfer', csrf, auth, limit, loadTicket, handler, openOnly, wrap(async (req, res) => {
    const type = getType(req.body?.type_id);
    if (!type) return res.status(400).json({ error: 'Unknown ticket type' });
    const ok = await bot.transferTicket(req.ticket.id, req.user, type.id);
    res.status(ok ? 200 : 400).json(ok ? { ok } : { error: 'Could not transfer' });
  }));

  app.post('/api/tickets/:id/close', csrf, auth, limit, loadTicket, handler, wrap(async (req, res) => {
    const reason = String(req.body?.reason || '').slice(0, 500) || null;
    const ok = await bot.closeTicket(req.ticket.id, req.user, reason);
    res.status(ok ? 200 : 400).json(ok ? { ok } : { error: 'Already closed' });
  }));

  // [DMO change] Close request: ask the opener if it's sorted (Close ticket / Keep open buttons in the ticket, src/closerequest.js).
  // { cancel: true } withdraws a question they haven't answered.
  app.post('/api/tickets/:id/close-request', csrf, auth, limit, loadTicket, handler, openOnly, wrap(async (req, res) => {
    const r = req.body?.cancel ? await bot.withdrawCloseRequest(req.ticket.id, req.user) : await bot.askToClose(req.ticket.id, req.user, req.hq ? 'HQ' : 'the dashboard');
    res.status(r === true ? 200 : 400).json(r === true ? { ok: true } : { error: r });
  }));

  // [DMO change] Whose turn it is, set by hand: { turn: 'staff' | 'member' } (src/turn.js).
  app.post('/api/tickets/:id/turn', csrf, auth, limit, loadTicket, handler, openOnly, wrap(async (req, res) => {
    const r = bot.setTurn(req.ticket.id, req.user, String(req.body?.turn || ''));
    res.status(r === true ? 200 : 400).json(r === true ? { ok: true } : { error: r });
  }));

  // [DMO change] Stage on types that have them (src/stages.js): { stage }. The member is told in the ticket.
  app.post('/api/tickets/:id/stage', csrf, auth, limit, loadTicket, handler, openOnly, wrap(async (req, res) => {
    const r = await bot.setStage(req.ticket.id, req.user, req.body?.stage, req.hq ? 'HQ' : 'the dashboard');
    res.status(r === true ? 200 : 400).json(r === true ? { ok: true } : { error: r });
  }));

  app.post('/api/tickets/:id/reopen', csrf, auth, limit, loadTicket, handler, wrap(async (req, res) => {
    if (req.ticket.status !== 'closed') return res.status(400).json({ error: 'The ticket is open' });
    // [DMO change] Anything Discord throws is said in words, not as "Server error".
    const ok = await bot.reopenTicket(req.ticket.id, req.user).catch((err) => { console.error(`Reopen #${req.ticket.id}:`, err); return `Couldn’t reopen it: ${String(err?.message || err).slice(0, 200)}`; });   // true, false (not closed) or why it failed
    res.status(ok === true ? 200 : 400).json(ok === true ? { ok } : { error: typeof ok === 'string' ? ok : 'Could not reopen it' });
  }));

  // People added by hand (the opener and the type's team are there anyway).
  app.get('/api/tickets/:id/people', auth, loadTicket, handler, wrap(async (req, res) => res.json({ people: await bot.ticketPeople(req.ticket.id) })));
  app.post('/api/tickets/:id/people', csrf, auth, limit, loadTicket, handler, openOnly, wrap(async (req, res) => {
    const id = String(req.body?.user_id || '');
    if (!SNOWFLAKE.test(id)) return res.status(400).json({ error: 'Pick someone from the server' });
    const r = await bot.setPerson(req.ticket.id, req.user, id, req.body?.add !== false);
    res.status(r === true ? 200 : 400).json(r === true ? { ok: true } : { error: r });
  }));

  // Assign: who can take it (its team), and giving it to one of them.
  app.get('/api/tickets/:id/handlers', auth, loadTicket, handler, wrap(async (req, res) => res.json({ handlers: await bot.ticketHandlers(req.ticket.id) })));
  app.post('/api/tickets/:id/assign', csrf, auth, limit, loadTicket, handler, openOnly, wrap(async (req, res) => {
    const id = String(req.body?.user_id || '');
    const to = (await bot.ticketHandlers(req.ticket.id)).find((h) => h.id === id) || (id === req.user.id ? { id, name: req.user.name } : null);
    if (!to) return res.status(400).json({ error: 'They aren’t on this ticket type’s team' });
    if (to.id === req.ticket.user_id) return res.status(400).json({ error: 'They opened this ticket, so someone else on the team has to handle it' });   // [DMO change]
    const ok = await bot.assignTicket(req.ticket.id, req.user, to);
    res.status(ok ? 200 : 400).json(ok ? { ok } : { error: 'Could not assign it' });
  }));

  app.post('/api/tickets/:id/tags', csrf, auth, limit, loadTicket, handler, (req, res) => {
    const list = tags.pick(req.body?.tags);
    if (!list) return res.status(400).json({ error: `At most ${tags.MAX_ON_TICKET} tags on a ticket` });
    bot.tagTicket(req.ticket.id, req.user, list);
    res.json({ ok: true, tags: list });
  });

  app.get('/api/tags', auth, (req, res) => res.json({ tags: tags.list() }));
  // People pickers for staff (adding someone to a ticket).
  app.get('/api/members', auth, staff, wrap(async (req, res) => {
    const v = String(req.query.q || '').trim();
    if (SNOWFLAKE.test(v)) { const u = await bot.lookupUser(v); return res.json({ members: u ? [u] : [] }); }
    res.json({ members: v.length >= 2 ? await bot.searchMembers(v) : [] });
  }));

  // ---------- Analytics ----------
  app.get('/api/analytics', auth, staff, (req, res) => {
    const days = [7, 14, 30, 90].includes(Number(req.query.days)) ? Number(req.query.days) : 14;
    const tzMs = Math.max(-840, Math.min(840, Number(req.query.tz) || 0)) * 60_000; // Date#getTimezoneOffset()
    const DAY = 864e5;
    const todayIdx = Math.floor((Date.now() - tzMs) / DAY);
    const since = (todayIdx - days + 1) * DAY + tzMs;
    const p = { guild: cfg.guildId, since, tz: tzMs, type: req.query.type ? Number(req.query.type) : null, tag: req.query.tag ? String(req.query.tag).slice(0, 40) : null };
    const tagged = (t) => `(@tag IS NULL OR EXISTS (SELECT 1 FROM json_each(COALESCE(${t}tags, '[]')) WHERE value = @tag COLLATE NOCASE))`;
    const where = `guild_id = @guild AND ${scope(req, p)} AND (@type IS NULL OR type_id = @type) AND ${tagged('tickets.')}`;
    const whereT = `t.guild_id = @guild AND ${scope(req, p, 't.')} AND (@type IS NULL OR t.type_id = @type) AND ${tagged('t.')}`;

    const series = new Map();
    for (let d = todayIdx - days + 1; d <= todayIdx; d++) series.set(d, { day: d * DAY + tzMs, opened: 0, closed: 0 });
    for (const r of prep(`SELECT CAST((created_at - @tz) / 86400000 AS INTEGER) AS d, COUNT(*) AS n FROM tickets
        WHERE ${where} AND created_at >= @since GROUP BY d`).all(p)) if (series.has(r.d)) series.get(r.d).opened = r.n;
    for (const r of prep(`SELECT CAST((closed_at - @tz) / 86400000 AS INTEGER) AS d, COUNT(*) AS n FROM tickets
        WHERE ${where} AND closed_at >= @since GROUP BY d`).all(p)) if (series.has(r.d)) series.get(r.d).closed = r.n;

    const totals = prep(`
      SELECT
        COALESCE(SUM(created_at >= @since), 0) AS opened,
        COALESCE(SUM(closed_at >= @since), 0)  AS closed,
        COALESCE(SUM(status = 'open'), 0)      AS open_now,
        AVG(CASE WHEN created_at >= @since AND first_response_at IS NOT NULL THEN first_response_at - created_at END) AS avg_first_response,
        AVG(CASE WHEN closed_at >= @since THEN closed_at - created_at END) AS avg_resolution,
        COALESCE(SUM(created_at >= @since AND first_response_at IS NULL AND status = 'closed'), 0) AS closed_unanswered,
        AVG(CASE WHEN rated_at >= @since THEN rating END) AS avg_rating,
        COALESCE(SUM(rated_at >= @since), 0) AS ratings
      FROM tickets WHERE ${where}`).get(p);

    const ratingDist = [0, 0, 0, 0, 0];
    for (const r of prep(`SELECT rating, COUNT(*) AS n FROM tickets WHERE ${where} AND rated_at >= @since GROUP BY rating`).all(p)) {
      if (r.rating >= 1 && r.rating <= 5) ratingDist[r.rating - 1] = r.n;
    }

    const byType = prep(`
      SELECT type_id, MAX(type_name) AS type_name, COUNT(*) AS opened,
        AVG(CASE WHEN first_response_at IS NOT NULL THEN first_response_at - created_at END) AS avg_first_response,
        AVG(rating) AS avg_rating, ${targets.BY_TYPE}
      FROM tickets WHERE ${where} AND created_at >= @since GROUP BY type_id ORDER BY opened DESC`).all(p);

    const byTag = prep(`
      SELECT j.value AS tag, COUNT(*) AS opened,
        AVG(CASE WHEN tickets.first_response_at IS NOT NULL THEN tickets.first_response_at - tickets.created_at END) AS avg_first_response,
        AVG(CASE WHEN tickets.closed_at IS NOT NULL THEN tickets.closed_at - tickets.created_at END) AS avg_resolution
      FROM tickets, json_each(COALESCE(tickets.tags, '[]')) j
      WHERE ${where} AND tickets.created_at >= @since GROUP BY j.value ORDER BY opened DESC`).all(p);

    // Staff: replies sent, tickets claimed and closed in the window.
    const staffMap = new Map();
    const row = (id, name, avatar) => {
      if (!staffMap.has(id)) staffMap.set(id, { id, name, avatar, replies: 0, notes: 0, claimed: 0, closed: 0 });
      const s = staffMap.get(id);
      if (name && !s.name) s.name = name;
      if (avatar && !s.avatar) s.avatar = avatar;
      return s;
    };
    for (const r of prep(`
      SELECT m.author_id AS id, MAX(m.author_name) AS name, MAX(m.author_avatar) AS avatar,
        SUM(m.is_note = 0) AS replies, SUM(m.is_note = 1) AS notes
      FROM messages m JOIN tickets t ON t.id = m.ticket_id
      WHERE ${whereT} AND m.is_staff = 1 AND m.author_id IS NOT NULL AND m.author_id != t.user_id AND m.created_at >= @since
      GROUP BY m.author_id`).all(p)) Object.assign(row(r.id, r.name, r.avatar), { replies: r.replies, notes: r.notes });
    for (const r of prep(`SELECT claimed_by AS id, MAX(claimed_by_name) AS name, COUNT(*) AS n FROM tickets
        WHERE ${where} AND claimed_by IS NOT NULL AND claimed_at >= @since GROUP BY claimed_by`).all(p)) row(r.id, r.name).claimed = r.n;
    for (const r of prep(`SELECT closed_by_id AS id, MAX(closed_by) AS name, COUNT(*) AS n FROM tickets
        WHERE ${where} AND closed_by_id IS NOT NULL AND closed_at >= @since AND closed_by_id != user_id GROUP BY closed_by_id`).all(p)) row(r.id, r.name).closed = r.n;
    const staffRows = [...staffMap.values()].sort((a, b) => b.closed - a.closed || b.replies - a.replies).slice(0, 25);

    // When tickets come in: by local hour of day.
    const hours = new Array(24).fill(0);
    for (const r of prep(`SELECT CAST(((created_at - @tz) % 86400000) / 3600000 AS INTEGER) AS h, COUNT(*) AS n FROM tickets
        WHERE ${where} AND created_at >= @since GROUP BY h`).all(p)) if (r.h >= 0 && r.h < 24) hours[r.h] = r.n;

    // [DMO change] The most recent low ratings, with what the opener said went wrong (src/ratingcomment.js).
    const lowRatings = prep(`SELECT id, subject, type_name, rating, rated_at, rating_comment AS comment, claimed_by_name FROM tickets
      WHERE ${where} AND rated_at >= @since AND rating BETWEEN 1 AND 3 ORDER BY rated_at DESC, id DESC LIMIT 20`).all(p);
    res.json({ days, series: [...series.values()], totals, ratingDist, byType, byTag, staff: staffRows, hours, lowRatings });
  });

  // ---------- Saved replies ----------
  app.get('/api/snippets', auth, staff, (req, res) => res.json({ snippets: q.listSnippets.all() }));

  function validateSnippet(body) {
    const name = String(body?.name || '').trim();
    const content = String(body?.content || '').trim();
    if (!name || name.length > 60) return { error: 'Name must be 1–60 characters' };
    if (!content || content.length > 2000) return { error: 'Text must be 1–2000 characters' };
    return { row: { name, content } };
  }
  app.post('/api/snippets', csrf, auth, admin, (req, res) => {
    const { row, error } = validateSnippet(req.body);
    if (error) return res.status(400).json({ error });
    if (q.snippetByName.get(row.name)) return res.status(409).json({ error: 'A saved reply with that name already exists' });
    const id = Number(q.insertSnippet.run({ ...row, updated_by: req.user.name, updated_at: Date.now() }).lastInsertRowid);
    log(req, 'snippet.create', row.name);
    res.json({ snippet: q.getSnippet.get(id) });
  });
  app.put('/api/snippets/:id', csrf, auth, admin, (req, res) => {
    const id = Number(req.params.id);
    if (!q.getSnippet.get(id)) return res.status(404).json({ error: 'Not found' });
    const { row, error } = validateSnippet(req.body);
    if (error) return res.status(400).json({ error });
    const clash = q.snippetByName.get(row.name);
    if (clash && clash.id !== id) return res.status(409).json({ error: 'A saved reply with that name already exists' });
    const before = q.getSnippet.get(id);
    q.updateSnippet.run({ ...row, id, updated_by: req.user.name, updated_at: Date.now() });
    log(req, 'snippet.update', row.name, audit.diff(before, row));
    res.json({ snippet: q.getSnippet.get(id) });
  });
  app.delete('/api/snippets/:id', csrf, auth, admin, (req, res) => {
    const sn = q.getSnippet.get(Number(req.params.id));
    if (sn) { q.deleteSnippet.run(sn.id); log(req, 'snippet.delete', sn.name); }
    res.json({ ok: true });
  });

  // ---------- Blacklist ----------
  app.get('/api/admin/blacklist', auth, admin, (req, res) => res.json({ entries: q.listBlacklist.all() }));
  app.post('/api/admin/blacklist', csrf, auth, admin, wrap(async (req, res) => {
    const userId = String(req.body?.user_id || '').trim();
    if (!SNOWFLAKE.test(userId)) return res.status(400).json({ error: 'Enter a Discord user ID' });
    const u = await bot.lookupUser(userId);
    const reason = String(req.body?.reason || '').slice(0, 200) || null;
    q.addBlacklist.run({ user_id: userId, user_name: u?.name || req.body?.user_name || null, reason, added_by: req.user.name, created_at: Date.now() });
    log(req, 'blacklist.add', `${u?.name || 'user'} (${userId})`, reason ? { reason } : null);
    res.json({ ok: true });
  }));
  app.delete('/api/admin/blacklist/:userId', csrf, auth, admin, (req, res) => {
    const e = q.getBlacklist.get(String(req.params.userId));
    if (e) { q.removeBlacklist.run(e.user_id); log(req, 'blacklist.remove', `${e.user_name || 'user'} (${e.user_id})`); }
    res.json({ ok: true });
  });

  // ---------- Admin: general settings ----------
  // Panels re-render on their own after a change.
  app.get('/api/admin/settings', auth, admin, (req, res) => res.json({ values: settings.get(), fields: settings.describe(), brandName: bot.brandName() }));

  app.put('/api/admin/settings', csrf, auth, admin, (req, res) => {
    const patch = req.body && typeof req.body === 'object' ? req.body : {};
    const before = settings.get();
    const r = settings.update(patch);
    if (r.error) return res.status(400).json({ error: r.error });
    const changed = audit.diff(before, r.values, Object.keys(patch));
    if (Object.keys(changed).length) log(req, 'settings.update', Object.keys(changed).map((k) => settings.DEFS[k]?.label || k).join(', '), changed);
    res.json({ values: r.values, brandName: bot.brandName() });
  });

  // ---------- Admin: ticket types & panels ----------
  app.get('/api/admin/meta', auth, admin, (req, res) => res.json(bot.guildMeta()));

  // People pickers: search server members by name, or resolve pasted user IDs.
  app.get('/api/admin/members', auth, admin, wrap(async (req, res) => {
    const q = String(req.query.q || '').trim();
    if (SNOWFLAKE.test(q)) { const u = await bot.lookupUser(q); return res.json({ members: u ? [u] : [] }); }
    res.json({ members: q.length >= 2 ? await bot.searchMembers(q) : [] });
  }));
  app.get('/api/admin/users', auth, admin, wrap(async (req, res) => {
    const ids = String(req.query.ids || '').split(',').filter((x) => SNOWFLAKE.test(x)).slice(0, 25);
    res.json({ users: await Promise.all(ids.map(async (id) => (await bot.lookupUser(id)) || { id, name: null })) });
  }));

  app.get('/api/admin/types', auth, admin, (req, res) => {
    const counts = Object.fromEntries(db.prepare(`SELECT type_id, COUNT(*) AS n FROM tickets WHERE status = 'open' GROUP BY type_id`).all().map((r) => [r.type_id, r.n]));
    res.json({ types: getTypes().map((t) => ({ ...t, open_count: counts[t.id] || 0, roster_matches: t.roster_rule ? roster.countMatching(t.roster_rule) : 0 })) });
  });

  const typeResult = (res, r) => (r.error ? res.status(r.status || 400).json({ error: r.error }) : res.json({ type: r.type }));
  const TYPE_FIELDS = ['name', 'emoji', 'description', 'role_ids', 'user_ids', 'roster_rule', 'category_id', 'log_channel_id', 'style', 'enabled', 'questions', 'reply_hours', 'stages'];   // [DMO change] the last two
  app.post('/api/admin/types', csrf, auth, admin, (req, res) => {
    const r = types.createType(req.body || {});
    if (r.type) log(req, 'type.create', r.type.name);
    typeResult(res, r);
  });
  app.put('/api/admin/types/:id', csrf, auth, admin, (req, res) => {
    const before = getType(Number(req.params.id));
    const r = types.updateType(Number(req.params.id), req.body || {});
    if (r.type) log(req, 'type.update', r.type.name, audit.diff(before, r.type, TYPE_FIELDS));
    typeResult(res, r);
  });

  app.post('/api/admin/types/:id/move', csrf, auth, admin, (req, res) => {
    const dir = req.body?.dir === 'up' ? 'up' : 'down';
    types.moveType(Number(req.params.id), dir);
    log(req, 'type.move', getType(Number(req.params.id))?.name, { direction: dir });
    res.json({ ok: true });
  });

  app.delete('/api/admin/types/:id', csrf, auth, admin, (req, res) => {
    const t = getType(Number(req.params.id));
    types.deleteType(Number(req.params.id));
    if (t) log(req, 'type.delete', t.name);
    res.json({ ok: true });
  });

  app.get('/api/admin/panels', auth, admin, (req, res) => res.json({ panels: bot.listPanels() }));

  app.post('/api/admin/panels', csrf, auth, admin, wrap(async (req, res) => {
    const channelId = String(req.body?.channel_id || '');
    if (!SNOWFLAKE.test(channelId)) return res.status(400).json({ error: 'Pick a channel' });
    const { row, error } = panels.validate(req.body || {});
    if (error) return res.status(400).json({ error });
    try {
      const panel = await bot.postPanel(channelId, row);
      log(req, 'panel.create', row.title || 'Panel', { channel: channelId });
      res.json({ panel });
    } catch (err) {
      res.status(502).json({ error: `Discord error: ${err.message}` });
    }
  }));

  app.put('/api/admin/panels/:messageId', csrf, auth, admin, wrap(async (req, res) => {
    const { row, error } = panels.validate(req.body || {});
    if (error) return res.status(400).json({ error });
    try {
      const panel = await bot.updatePanel(String(req.params.messageId), row);
      if (!panel) return res.status(404).json({ error: 'Panel not found' });
      log(req, 'panel.update', row.title || 'Panel');
      res.json({ panel });
    } catch (err) {
      res.status(502).json({ error: `Discord error: ${err.message}` });
    }
  }));

  // [DMO change] A known issue notice on a panel (src/notice.js); empty text takes it down.
  app.post('/api/admin/panels/:messageId/notice', csrf, auth, admin, wrap(async (req, res) => {
    const r = await bot.setPanelNotice(String(req.params.messageId), req.body || {});
    if (r.error) return res.status(r.status || 400).json({ error: r.error });
    log(req, 'panel.notice', r.title || 'Panel', r.notice ? { notice: r.notice, until: r.until } : { notice: null });
    res.json({ panel: r.panel });
  }));

  app.delete('/api/admin/panels/:messageId', csrf, auth, admin, wrap(async (req, res) => {
    const p = q.getPanel.get(String(req.params.messageId));
    await bot.deletePanel(String(req.params.messageId));
    if (p) log(req, 'panel.delete', p.title || 'Panel');
    res.json({ ok: true });
  }));

  // ---------- Admin: roster link ----------
  // Status, and what roster rules can be built from (rosters, ranks, departments in the synced directory).
  app.get('/api/admin/roster', auth, admin, (req, res) => res.json({ ...roster.status(), options: roster.options(), maxRuleUsers: roster.MAX_RULE_USERS }));
  // How many members a rule (not saved yet) would match, for the type editor.
  app.post('/api/admin/roster/preview', csrf, auth, admin, (req, res) => {
    const rule = roster.normalizeRule(req.body?.rule);
    res.json({ rule, count: rule ? roster.countMatching(rule) : 0 });
  });
  app.post('/api/admin/roster/sync', csrf, auth, admin, limit, wrap(async (req, res) => {
    if (!roster.configured()) return res.status(400).json({ error: 'Set the roster address (Settings → Roster) and ROSTER_SECRET in .env first' });
    const r = await roster.sync();
    if (r.ok) await roster.pushStats();
    log(req, 'roster.sync', null, r.ok ? { members: r.count } : { error: r.error });
    res.json({ ...roster.status(), options: roster.options(), result: r });
  }));

  // ---------- Admin: system, backups, audit log ----------
  app.get('/api/admin/system', auth, admin, (req, res) => {
    const file = path.resolve(cfg.dbPath);
    const size = (f) => { try { return fs.statSync(f).size; } catch { return 0; } };
    const counts = db.prepare(`SELECT COUNT(*) AS total, COALESCE(SUM(status = 'open'), 0) AS open FROM tickets WHERE guild_id = ?`).get(cfg.guildId);
    res.json({
      version, node: process.version, startedAt: STARTED, uptime: Math.round((Date.now() - STARTED) / 1000),
      discord: bot.health ? bot.health() : { ready: bot.isReady() },
      db: { size: size(file) + size(`${file}-wal`), tickets: counts.total, open: counts.open, messages: db.prepare('SELECT COUNT(*) AS n FROM messages').get().n },
      backups: backup.status(),
      roster: roster.status(),
    });
  });

  app.get('/api/admin/audit', auth, admin, (req, res) => {
    const before = Number(req.query.before) || undefined;
    res.json({ entries: audit.list({ before, limit: 50 }) });
  });

  app.put('/api/admin/tags', csrf, auth, admin, (req, res) => {
    const before = tags.list();
    const r = tags.save(req.body?.tags);
    if (r.error) return res.status(400).json(r);
    log(req, 'tags.update', null, { tags: [before.join(', ') || 'none', r.tags.join(', ') || 'none'] });
    res.json(r);
  });

  // A fresh, consistent copy of the database. Keep it private: it holds every transcript.
  // ?as=json: { name, size, data (base64) } for HQ, whose calls carry JSON (up to 20 MB).
  app.get('/api/admin/backup', auth, admin, wrap(async (req, res) => {
    const file = await backup.forDownload();
    log(req, 'backup.download');
    const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');
    if (req.query.as === 'json') {
      try {
        const size = fs.statSync(file).size;
        if (size > 20 * 1024 * 1024) return res.status(413).json({ error: `The backup is ${Math.ceil(size / 1048576)} MB, too big to send through HQ. Download it from the bot’s dashboard.` });
        return res.json({ name: `tickets-backup-${stamp}.db`, size, data: fs.readFileSync(file).toString('base64') });
      } finally { fs.rm(file, { force: true }, () => {}); }
    }
    res.download(file, `tickets-backup-${stamp}.db`, () => fs.rm(file, { force: true }, () => {}));
  }));

  // ---------- Live updates (Server-Sent Events) ----------
  const clients = new Set();
  app.get('/api/events', auth, (req, res) => {
    res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.flushHeaders();
    res.write('retry: 3000\n\n');
    const c = { res, userId: req.user.id, access: req.access };
    clients.add(c);
    // Access can change (roles granted/removed): refresh it every minute for long-lived streams.
    const refresh = setInterval(async () => { c.access = await bot.getAccess(c.userId); }, 60_000);
    req.on('close', () => { clearInterval(refresh); clients.delete(c); });
  });
  setInterval(() => { for (const c of clients) c.res.write(': ping\n\n'); }, 25_000).unref();

  bus.on('event', (ev) => {
    const payload = { ...ev };
    delete payload.ownerId;
    if (payload.message) payload.message = parseAtt(payload.message);
    if (payload.ticket) payload.ticket = parseTicket(payload.ticket);
    const data = `data: ${JSON.stringify(payload)}\n\n`;
    const note = ev.staffOnly || payload.message?.is_note;
    for (const c of clients) {
      const handles = access.canHandle(c.access, { type_id: ev.typeId })
        || (ev.prevTypeId != null && access.canHandle(c.access, { type_id: ev.prevTypeId }));
      if (handles || (!note && c.userId === ev.ownerId)) c.res.write(data);
    }
  });

  // ---------- Static dashboard ----------
  const pub = path.join(__dirname, '..', 'public');
  app.use(express.static(pub, {
    maxAge: '1h',
    setHeaders: (res, file) => {
      if (file.endsWith('.html')) res.set('Cache-Control', 'no-cache');
      if (/\.(woff2|png)$/.test(file)) res.set('Cache-Control', 'public, max-age=2592000, immutable');
    },
  }));

  app.use('/api', (req, res) => res.status(404).json({ error: 'Not found' }));

  app.use((err, req, res, _next) => {
    // A body over the limit (32 kb, or 12 MB for replies with files): say so instead of a server error.
    if (err && err.type === 'entity.too.large') return res.status(413).json({ error: /\/messages$/.test(req.path) ? 'Files can be 8 MB at most, together' : 'That’s too long' });
    console.error(err);
    res.status(500).json({ error: 'Server error' });
  });

  return app.listen(cfg.port, () => console.log(`Dashboard on ${cfg.baseUrl} (port ${cfg.port})`));
};
