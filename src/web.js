const path = require('path');
const crypto = require('crypto');
const express = require('express');
const compression = require('compression');
const cookieSession = require('cookie-session');
const cfg = require('./config');
const bus = require('./bus');
const access = require('./access');
const { db, q, prep, getTypes, getType, invalidateTypes } = require('./db');

const STYLES = ['Primary', 'Secondary', 'Success', 'Danger'];
const SNOWFLAKE = /^\d{17,20}$/;

module.exports = function startWeb(bot) {
  const app = express();
  app.set('trust proxy', 1);
  app.disable('x-powered-by');

  // Gzip everything except the live event stream (compression would buffer it).
  app.use(compression({ filter: (req, res) => req.path !== '/api/events' && compression.filter(req, res) }));
  app.use(express.json({ limit: '32kb' }));
  app.use(cookieSession({
    name: 'tk', keys: [cfg.sessionSecret], maxAge: 7 * 24 * 3600 * 1000,
    httpOnly: true, sameSite: 'lax', secure: cfg.baseUrl.startsWith('https'),
  }));
  app.use((req, res, next) => {
    res.set({ 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'same-origin' });
    next();
  });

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
    res.redirect('/');
  });

  // ---------- Middleware ----------
  async function auth(req, res, next) {
    const user = req.session?.user;
    if (!user) return res.status(401).json({ error: 'Not logged in' });
    req.user = user;
    req.access = await bot.getAccess(user.id);
    req.isStaff = access.isStaff(req.access);
    next();
  }
  const admin = (req, res, next) => (req.access.admin ? next() : res.status(403).json({ error: 'Requires Manage Server permission' }));
  // CSRF guard: browsers can't send this header cross-site without CORS preflight.
  const csrf = (req, res, next) => (req.get('x-requested-with') === 'fetch' ? next() : res.status(403).json({ error: 'Bad request' }));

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

  // SQL fragment limiting tickets to what this user may see.
  function scope(req, p) {
    const ids = access.typeIds(req.access);
    if (ids === null) return '1=1';
    p.uid = req.user.id;
    return ids.length ? `(user_id = @uid OR type_id IN (${ids.map(Number).join(',')}))` : 'user_id = @uid';
  }

  // ---------- Account & tickets ----------
  app.post('/auth/logout', csrf, (req, res) => { req.session = null; res.json({ ok: true }); });

  app.get('/api/me', auth, (req, res) => res.json({
    ...req.user,
    isStaff: req.isStaff,
    isAdmin: req.access.admin,
    allTypes: req.access.all,
    typeIds: access.typeIds(req.access),
  }));

  // Public-ish type list (names/emojis) for filters and badges.
  app.get('/api/types', auth, (req, res) => {
    res.json({ types: getTypes().map((t) => ({ id: t.id, name: t.name, emoji: t.emoji, enabled: t.enabled })) });
  });

  app.get('/api/stats', auth, (req, res) => {
    if (!req.isStaff) return res.status(403).json({ error: 'Staff only' });
    const p = { guild: cfg.guildId, since: Date.now() - 864e5 };
    const where = scope(req, p);
    res.json(prep(`
      SELECT
        COALESCE(SUM(status = 'open'), 0)                          AS open,
        COALESCE(SUM(status = 'open' AND claimed_by IS NULL), 0)   AS unclaimed,
        COALESCE(SUM(status = 'closed' AND closed_at > @since), 0) AS closed24h,
        COUNT(*)                                                   AS total
      FROM tickets WHERE guild_id = @guild AND ${where}`).get(p));
  });

  app.get('/api/tickets', auth, (req, res) => {
    const status = String(req.query.status || 'open');
    const search = String(req.query.q || '').trim();
    const limit = Math.min(Number(req.query.limit) || 50, 100);
    const p = { guild: cfg.guildId, limit };
    const where = ['guild_id = @guild', scope(req, p)];
    if (status === 'open' || status === 'closed') { where.push('status = @status'); p.status = status; }
    if (status === 'unclaimed') where.push(`status = 'open' AND claimed_by IS NULL`);
    if (status === 'mine') { where.push(`status = 'open' AND claimed_by = @me`); p.me = req.user.id; }
    if (req.query.type) { where.push('type_id = @type'); p.type = Number(req.query.type); }
    if (search) {
      where.push(`(subject LIKE @s ESCAPE '\\' OR user_name LIKE @s ESCAPE '\\' OR id = @num OR user_id = @raw)`);
      p.s = `%${search.replace(/[\\%_]/g, '\\$&')}%`;
      p.raw = search;
      p.num = Number(search.replace(/^#/, '')) || -1;
    }
    if (req.query.before) { where.push('id < @before'); p.before = Number(req.query.before); }
    const rows = prep(`SELECT * FROM tickets WHERE ${where.join(' AND ')} ORDER BY id DESC LIMIT @limit`).all(p);
    res.json({ tickets: rows, hasMore: rows.length === limit });
  });

  app.get('/api/tickets/:id', auth, loadTicket, (req, res) => {
    const messages = q.messages.all(req.ticket.id).map((m) => ({ ...m, attachments: JSON.parse(m.attachments || '[]') }));
    res.json({ ticket: req.ticket, messages, canHandle: req.canHandle });
  });

  app.post('/api/tickets/:id/messages', csrf, auth, loadTicket, handler, async (req, res) => {
    const content = String(req.body?.content || '').trim();
    if (!content || content.length > 2000) return res.status(400).json({ error: 'Message must be 1–2000 characters' });
    if (req.ticket.status !== 'open') return res.status(400).json({ error: 'Ticket is closed' });
    try {
      const msg = await bot.sendFromWeb(req.ticket.id, req.user, content);
      res.json({ message: { ...msg, attachments: [] } });
    } catch (err) {
      res.status(502).json({ error: `Discord error: ${err.message}` });
    }
  });

  app.post('/api/tickets/:id/claim', csrf, auth, loadTicket, handler, async (req, res) => {
    const ok = await bot.claimTicket(req.ticket.id, req.user);
    res.status(ok ? 200 : 400).json(ok ? { ok } : { error: 'Could not claim' });
  });

  app.post('/api/tickets/:id/close', csrf, auth, loadTicket, handler, async (req, res) => {
    const reason = String(req.body?.reason || '').slice(0, 500) || null;
    const ok = await bot.closeTicket(req.ticket.id, req.user, reason);
    res.status(ok ? 200 : 400).json(ok ? { ok } : { error: 'Already closed' });
  });

  // ---------- Admin: ticket types & panels ----------
  const refreshPanels = () => bot.refreshPanels().catch((err) => console.error('Panel refresh failed:', err.message));

  function validateType(body) {
    const name = String(body.name || '').trim();
    if (!name || name.length > 80) return { error: 'Name must be 1–80 characters' };
    const emoji = String(body.emoji || '').trim();
    const emojiOk = !emoji || /^<a?:\w{2,32}:\d{17,20}>$/.test(emoji) || (emoji.length <= 16 && /\p{Extended_Pictographic}/u.test(emoji) && !/[\w\s]/.test(emoji));
    if (!emojiOk) return { error: 'Emoji must be a single emoji or a custom emoji like <:name:123456789012345678>' };
    const roleIds = Array.isArray(body.role_ids) ? [...new Set(body.role_ids.map(String))] : [];
    if (roleIds.some((r) => !SNOWFLAKE.test(r)) || roleIds.length > 25) return { error: 'Invalid roles' };
    const categoryId = body.category_id ? String(body.category_id) : null;
    if (categoryId && !SNOWFLAKE.test(categoryId)) return { error: 'Invalid category' };
    return {
      row: {
        name,
        emoji: emoji || null,
        description: String(body.description || '').trim().slice(0, 100) || null,
        role_ids: JSON.stringify(roleIds),
        category_id: categoryId,
        style: STYLES.includes(body.style) ? body.style : 'Primary',
        enabled: body.enabled === false ? 0 : 1,
      },
    };
  }

  app.get('/api/admin/meta', auth, admin, (req, res) => res.json(bot.guildMeta()));

  app.get('/api/admin/types', auth, admin, (req, res) => {
    const counts = Object.fromEntries(db.prepare(`SELECT type_id, COUNT(*) AS n FROM tickets WHERE status = 'open' GROUP BY type_id`).all().map((r) => [r.type_id, r.n]));
    res.json({ types: getTypes().map((t) => ({ ...t, open_count: counts[t.id] || 0 })) });
  });

  app.post('/api/admin/types', csrf, auth, admin, (req, res) => {
    if (getTypes().length >= 25) return res.status(400).json({ error: 'Discord allows at most 25 buttons per panel' });
    const { row, error } = validateType(req.body || {});
    if (error) return res.status(400).json({ error });
    const id = Number(q.insertType.run(row).lastInsertRowid);
    invalidateTypes();
    refreshPanels();
    res.json({ type: getType(id) });
  });

  app.put('/api/admin/types/:id', csrf, auth, admin, (req, res) => {
    const id = Number(req.params.id);
    if (!getType(id)) return res.status(404).json({ error: 'Type not found' });
    const { row, error } = validateType(req.body || {});
    if (error) return res.status(400).json({ error });
    q.updateType.run({ ...row, id });
    invalidateTypes();
    refreshPanels();
    res.json({ type: getType(id) });
  });

  app.post('/api/admin/types/:id/move', csrf, auth, admin, (req, res) => {
    const types = [...getTypes()];
    const i = types.findIndex((t) => t.id === Number(req.params.id));
    const j = i + (req.body?.dir === 'up' ? -1 : 1);
    if (i < 0 || j < 0 || j >= types.length) return res.json({ ok: true });
    [types[i], types[j]] = [types[j], types[i]];
    db.transaction(() => types.forEach((t, idx) => q.setTypePosition.run(idx, t.id)))();
    invalidateTypes();
    refreshPanels();
    res.json({ ok: true });
  });

  app.delete('/api/admin/types/:id', csrf, auth, admin, (req, res) => {
    // Existing tickets keep their type name; only head staff/admins can handle them afterwards.
    q.deleteType.run(Number(req.params.id));
    invalidateTypes();
    refreshPanels();
    res.json({ ok: true });
  });

  app.get('/api/admin/panels', auth, admin, (req, res) => res.json({ panels: bot.listPanels() }));

  app.post('/api/admin/panels', csrf, auth, admin, async (req, res) => {
    const channelId = String(req.body?.channel_id || '');
    if (!SNOWFLAKE.test(channelId)) return res.status(400).json({ error: 'Pick a channel' });
    try {
      const panel = await bot.postPanel(channelId, String(req.body.title || '').slice(0, 256) || null, String(req.body.description || '').slice(0, 1000) || null);
      res.json({ panel });
    } catch (err) {
      res.status(502).json({ error: `Discord error: ${err.message}` });
    }
  });

  app.delete('/api/admin/panels/:messageId', csrf, auth, admin, async (req, res) => {
    await bot.deletePanel(String(req.params.messageId));
    res.json({ ok: true });
  });

  // ---------- Live updates (Server-Sent Events) ----------
  const clients = new Set();
  app.get('/api/events', auth, (req, res) => {
    res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.flushHeaders();
    res.write('retry: 3000\n\n');
    const c = { res, userId: req.user.id, access: req.access };
    clients.add(c);
    req.on('close', () => clients.delete(c));
  });
  setInterval(() => { for (const c of clients) c.res.write(': ping\n\n'); }, 25_000).unref();

  bus.on('event', (ev) => {
    const payload = { ...ev };
    if (payload.message && typeof payload.message.attachments === 'string') {
      payload.message = { ...payload.message, attachments: JSON.parse(payload.message.attachments || '[]') };
    }
    const data = `data: ${JSON.stringify(payload)}\n\n`;
    for (const c of clients) {
      if (c.userId === ev.ownerId || access.canHandle(c.access, { type_id: ev.typeId })) c.res.write(data);
    }
  });

  // ---------- Static dashboard ----------
  app.use(express.static(path.join(__dirname, '..', 'public'), {
    maxAge: '1h',
    setHeaders: (res, file) => { if (file.endsWith('.html')) res.set('Cache-Control', 'no-cache'); },
  }));

  app.use((err, req, res, _next) => {
    console.error(err);
    res.status(500).json({ error: 'Server error' });
  });

  return app.listen(cfg.port, () => console.log(`Dashboard on ${cfg.baseUrl} (port ${cfg.port})`));
};
