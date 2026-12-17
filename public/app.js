'use strict';

const $ = (s, root = document) => root.querySelector(s);
const $$ = (s, root = document) => [...root.querySelectorAll(s)];

const state = {
  me: null,
  brand: 'Tickets',
  status: 'open',
  search: '',
  typeFilter: '',
  prioFilter: '',
  sort: 'newest',
  types: new Map(),     // id -> { id, name, emoji, enabled }
  tickets: [],          // current list
  hasMore: false,
  current: null,        // open ticket object
  canHandle: false,     // may the user act on the open ticket?
  detail: null,         // { history, recent, blacklisted, roster }
  messages: [],         // messages of the open ticket
  mode: 'reply',        // composer: reply | note
  snippets: [],
  unread: new Set(JSON.parse(localStorage.getItem('tk.unread') || '[]')),
  notify: localStorage.getItem('tk.notify') === '1',
  view: 'tickets',
};

// ---------- Helpers ----------
async function api(url, opts = {}) {
  const res = await fetch(url, {
    ...opts,
    headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'fetch', ...(opts.headers || {}) },
  });
  if (res.status === 401) { showLogin(); throw new Error('Not logged in'); }
  const data = await res.json().catch(() => ({}));
  // Staff handle tickets on HQ while it is the desk.
  if (res.status === 403 && data.hq) { location.href = data.hq; throw new Error('HANDLED_ON_HQ'); }
  if (!res.ok) throw new Error(data.error || res.statusText);
  return data;
}
const post = (url, body = {}) => api(url, { method: 'POST', body: JSON.stringify(body) });

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// Minimal, safe Discord-style markdown (input is escaped first).
function md(s) {
  const owner = state.current;
  return esc(s)
    .replace(/```(?:\w+\n)?([\s\S]*?)```/g, '<pre>$1</pre>')
    .replace(/`([^`\n]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>')
    .replace(/__([^_]+)__/g, '<u>$1</u>')
    .replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<i>$2</i>')
    .replace(/~~([^~]+)~~/g, '<s>$1</s>')
    .replace(/&lt;@!?(\d{17,20})&gt;/g, (_, id) => `<span class="mention">@${id === owner?.user_id ? esc(owner.user_name) : 'user'}</span>`)
    .replace(/&lt;@&amp;(\d{17,20})&gt;/g, '<span class="mention">@role</span>')
    .replace(/&lt;#(\d{17,20})&gt;/g, '<span class="mention">#channel</span>')
    .replace(/(https?:\/\/[^\s<]+)/g, '<a href="$1" target="_blank" rel="noopener noreferrer">$1</a>');
}

// Avatars: the Discord picture, or coloured initials when there is none or it fails to load.
const AV_COLORS = ['#6f8f52', '#557a96', '#9a6352', '#7d6496', '#4f8f82', '#8f7c45', '#62708a', '#a05f6e'];
function initialsAvatar(name) {
  const words = String(name || '?').trim().split(/\s+/).filter(Boolean);
  const ini = ((words[0]?.[0] || '?') + (words.length > 1 ? words.at(-1)[0] : '')).toUpperCase();
  let h = 0;
  for (const c of String(name || '')) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" fill="${AV_COLORS[h % AV_COLORS.length]}"/>`
    + `<text x="50%" y="50%" dominant-baseline="central" text-anchor="middle" font-family="Helvetica,Arial,sans-serif" font-size="26" font-weight="700" fill="#fff">${esc(ini)}</text></svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}
const av = (url, name, cls = '') => `<img class="av-img${cls ? ` ${cls}` : ''}" src="${esc(url || initialsAvatar(name))}" data-name="${esc(name || '')}" alt="" loading="lazy">`;
document.addEventListener('error', (e) => {
  const img = e.target;
  if (img?.tagName === 'IMG' && img.classList.contains('av-img') && !img.dataset.fallback) {
    img.dataset.fallback = '1';
    img.src = initialsAvatar(img.dataset.name || img.alt || '?');
  }
}, true);
const fileNo = (id) => String(id).padStart(4, '0');
const fmtTime = (ts) => new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
const fmtDay = (ts) => new Date(ts).toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });
const fmtDate = (ts) => new Date(ts).toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
function ago(ts) {
  const s = (Date.now() - ts) / 1000;
  if (s < 60) return 'now';
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  if (s < 604800) return `${Math.floor(s / 86400)}d`;
  return new Date(ts).toLocaleDateString([], { day: 'numeric', month: 'short' });
}
function dur(ms) {
  if (ms == null || Number.isNaN(ms)) return '—';
  const m = ms / 60000;
  if (m < 1) return '<1 min';
  if (m < 60) return `${Math.round(m)} min`;
  const h = m / 60;
  if (h < 48) return `${h.toFixed(h < 10 ? 1 : 0)} h`;
  return `${(h / 24).toFixed(1)} days`;
}
const stars = (n) => (n ? `<span class="stars" title="${n} of 5">${'★'.repeat(n)}${'☆'.repeat(5 - n)}</span>` : '');
const prioChip = (p) => (p && p !== 'normal' ? `<span class="prio ${esc(p)}">${esc(p)}</span>` : '');

let toastTimer;
function toast(text, ok = false) {
  const t = $('#toast');
  t.textContent = text;
  t.className = `toast${ok ? ' ok' : ''}`;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), 3200);
}

function debounce(fn, ms) {
  let t;
  return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); };
}

function emojiHtml(e) {
  const m = /^<(a?):\w+:(\d+)>$/.exec(e || '');
  if (m) return `<img src="https://cdn.discordapp.com/emojis/${m[2]}.${m[1] ? 'gif' : 'png'}?size=32" alt="" style="width:1.2em;height:1.2em;vertical-align:-0.2em">`;
  return esc(e || '');
}

// ---------- Theme: Auto / Light / Dark ----------
function applyTheme(choice) {
  try { if (choice === 'auto') localStorage.removeItem('tk.theme'); else localStorage.setItem('tk.theme', choice); } catch { /* ignore */ }
  const t = choice === 'auto' ? (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light') : choice;
  document.documentElement.setAttribute('data-theme', t);
  $('meta[name="theme-color"]')?.setAttribute('content', t === 'dark' ? '#0d0d0c' : '#f3f1ea');
  $$('[data-theme-set]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.themeSet === choice)));
}
$$('[data-theme-set]').forEach((b) => (b.onclick = () => applyTheme(b.dataset.themeSet)));
applyTheme(localStorage.getItem('tk.theme') || 'auto');
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => { if (!localStorage.getItem('tk.theme')) applyTheme('auto'); });

// ---------- Auth ----------
function showLogin() {
  $('#app').hidden = true;
  $('#login').hidden = false;
}

function setBrand(name) {
  state.brand = name;
  $$('[data-brand]').forEach((el) => (el.textContent = name));
  document.title = `Tickets · ${name}`;
}

$('#boot-error [data-reload]').onclick = () => location.reload();

function showBootError(msg) {
  $('#login').hidden = true;
  $('#app').hidden = true;
  $('#boot-error [data-msg]').textContent = msg;
  $('#boot-error').hidden = false;
}

function showDiscordStatus(c) {
  const el = $('#discord-down');
  el.hidden = !c.discordError;
  el.textContent = c.discordError ? `The bot can't connect to Discord: ${c.discordError}` : '';
}

// While HQ is the desk: staff are pointed there; admins see that this dashboard is the fallback.
function showHqDesk(url) {
  state.hqDesk = url || null;
  const note = $('#hq-note');
  note.hidden = !url;
  if (url) $('a', note).href = url;
  const bar = $('#hq-banner');
  bar.hidden = !url || !state.me?.isAdmin;
  if (url) $('a', bar).href = url;
}

async function boot() {
  api('/api/config').then((c) => { setBrand(c.brandName); showDiscordStatus(c); showHqDesk(c.hqDesk); }).catch(() => {});
  try {
    state.me = await api('/api/me');
  } catch (err) {
    if (err.message !== 'Not logged in' && err.message !== 'HANDLED_ON_HQ') showBootError(err instanceof TypeError ? 'The server is not responding. Is the bot running?' : err.message);
    return;
  }
  setBrand(state.me.brandName || state.brand);
  $('#login').hidden = true;
  $('#app').hidden = false;
  $('#me-avatar').dataset.name = state.me.name;
  $('#me-avatar').src = state.me.avatar || initialsAvatar(state.me.name);
  $('#me-name').textContent = state.me.name;
  $('[data-me-name]').textContent = state.me.name;
  $('[data-me-role]').textContent = state.me.isAdmin ? 'Admin' : state.me.isStaff ? 'Staff' : 'Member';
  document.body.classList.toggle('staff', state.me.isStaff);
  showHqDesk(state.hqDesk);
  $$('[data-staff]').forEach((el) => (el.hidden = !state.me.isStaff));
  $('#stats').hidden = !state.me.isStaff;
  $('#settings-link').hidden = !state.me.isAdmin;
  updateNotifyButton();

  await loadTypes();
  await loadList();
  if (state.me.isStaff) {
    loadStats();
    api('/api/snippets').then((d) => (state.snippets = d.snippets)).catch(() => {});
  }
  connectEvents();
  route();
}

$('#logout').onclick = async () => {
  await api('/auth/logout', { method: 'POST' }).catch(() => {});
  location.href = '/';
};

// ---------- Ticket types ----------
async function loadTypes() {
  const { types } = await api('/api/types');
  state.types = new Map(types.map((t) => [t.id, t]));
  // Filters show the types this user handles (all of them for head staff/admins).
  const mine = state.me.allTypes ? types : types.filter((t) => (state.me.typeIds || []).includes(t.id));
  const opts = '<option value="">All types</option>' + mine.map((t) => `<option value="${t.id}">${t.emoji && !t.emoji.startsWith('<') ? `${esc(t.emoji)} ` : ''}${esc(t.name)}</option>`).join('');
  const sel = $('#type-filter');
  sel.hidden = !state.me.isStaff || mine.length < 2;
  sel.innerHTML = opts;
  $('#a-type').innerHTML = opts;
  if (state.typeFilter && !mine.some((t) => String(t.id) === state.typeFilter)) state.typeFilter = '';
  sel.value = state.typeFilter;
  // Transfer menu lists every type (moving a ticket to a team you're not on is allowed).
  $('#t-transfer').innerHTML = types.map((t) => `<option value="${t.id}">${t.emoji && !t.emoji.startsWith('<') ? `${esc(t.emoji)} ` : ''}${esc(t.name)}</option>`).join('');
}

const typeLabel = (t) => {
  const type = state.types.get(t.type_id);
  const name = type?.name || t.type_name;
  return name ? `${type?.emoji && !type.emoji.startsWith('<') ? `${type.emoji} ` : ''}${name}` : '';
};

// Can this user see the ticket at all (after a transfer it may leave their scope)?
const canSee = (t) => state.me.allTypes || t.user_id === state.me.id || (state.me.typeIds || []).includes(t.type_id);

// ---------- Ticket list ----------
let listSeq = 0;
async function loadList(append = false) {
  const seq = ++listSeq;
  const p = new URLSearchParams({ status: state.status, q: state.search, sort: state.sort, limit: 50 });
  if (state.typeFilter) p.set('type', state.typeFilter);
  if (state.prioFilter) p.set('priority', state.prioFilter);
  if (append) p.set('offset', state.tickets.length);
  if (!append && !state.tickets.length) $('#list').innerHTML = '<li class="skeleton"></li>'.repeat(6);
  const { tickets, hasMore } = await api(`/api/tickets?${p}`);
  if (seq !== listSeq) return; // a newer filter won
  state.tickets = append ? state.tickets.concat(tickets) : tickets;
  state.hasMore = hasMore;
  renderList();
}

function matchesFilter(t) {
  if (!canSee(t)) return false;
  if (state.typeFilter && String(t.type_id) !== state.typeFilter) return false;
  if (state.prioFilter && t.priority !== state.prioFilter) return false;
  switch (state.status) {
    case 'open': return t.status === 'open';
    case 'closed': return t.status === 'closed';
    case 'unclaimed': return t.status === 'open' && !t.claimed_by;
    case 'mine': return t.status === 'open' && t.claimed_by === state.me.id;
    default: return true;
  }
}

const RANK = { urgent: 0, high: 1, normal: 2, low: 3 };
// "No reply · 3h": an open ticket nobody on staff has answered yet. Late after the reminder time (or an hour).
function waitChip(t, long = false) {
  const ms = Date.now() - t.created_at;
  const late = ms > (state.remindMs || 3600_000);
  return `<span class="chip wait${late ? ' late' : ''}" title="Waiting for a first reply since ${esc(new Date(t.created_at).toLocaleString())}">${long ? 'No reply for ' : 'No reply · '}${ago(t.created_at) === 'now' ? '<1m' : ago(t.created_at)}</span>`;
}
function compare(a, b) {
  switch (state.sort) {
    case 'oldest': return a.id - b.id;
    case 'activity': return (b.last_activity || 0) - (a.last_activity || 0) || b.id - a.id;
    case 'priority': return (RANK[a.priority] ?? 2) - (RANK[b.priority] ?? 2) || b.id - a.id;
    default: return b.id - a.id;
  }
}

function ticketItem(t) {
  const badges = [];
  if (state.status === 'all' || t.status === 'closed') badges.push(`<span class="chip mono ${t.status}">${t.status}</span>`);
  badges.push(prioChip(t.priority));
  const tl = typeLabel(t);
  if (tl) badges.push(`<span class="chip">${esc(tl)}</span>`);
  if (t.status === 'open' && state.me.isStaff && !t.first_response_at) badges.push(waitChip(t));
  if (t.status === 'open' && t.claimed_by_name) badges.push(`<span class="chip claimed">${t.claimed_by === state.me.id ? 'You' : esc(t.claimed_by_name)}</span>`);
  if (t.rating) badges.push(stars(t.rating));
  const cls = [state.current?.id === t.id ? 'active' : '', state.unread.has(t.id) ? 'unread' : '', t.status === 'open' ? `p-${t.priority || 'normal'}` : ''].join(' ');
  return `<li data-id="${t.id}" class="${cls}">
    ${av(t.user_avatar, t.user_name)}
    <div class="li-top"><span>${esc(t.user_name)}</span><span class="file-no">#${fileNo(t.id)} · ${ago(t.last_activity || t.created_at)}</span></div>
    <div class="li-subject">${esc(t.subject)}</div>
    <div class="li-bottom">${badges.join('')}<span class="count" title="Messages">${t.message_count} msg</span></div>
  </li>`;
}

function renderList() {
  const list = $('#list');
  list.innerHTML = state.tickets.length
    ? state.tickets.map(ticketItem).join('')
    : `<li class="list-empty">${state.search ? 'Nothing matches that search.' : state.status === 'open' ? 'No open tickets. A quiet desk.' : 'Nothing here.'}</li>`;
  $('#more').hidden = !state.hasMore;
  updateTitle();
}

function upsertTicket(t, { flash = false } = {}) {
  const idx = state.tickets.findIndex((x) => x.id === t.id);
  const fits = matchesFilter(t) && !state.search;
  if (idx >= 0) {
    if (matchesFilter(t)) state.tickets[idx] = t;
    else state.tickets.splice(idx, 1);
  } else if (fits) {
    state.tickets.push(t);
  }
  state.tickets.sort(compare);
  renderList();
  if (flash) $(`#list li[data-id="${t.id}"]`)?.classList.add('flash');
  if (state.current?.id === t.id) {
    if (!canSee(t)) { toast('That ticket moved to a team you are not on'); location.hash = '#/'; return; }
    state.current = t;
    renderHeader();
    renderInfo();
  }
}

function markRead(id) {
  if (state.unread.delete(id)) {
    localStorage.setItem('tk.unread', JSON.stringify([...state.unread]));
    $(`#list li[data-id="${id}"]`)?.classList.remove('unread');
    updateTitle();
  }
}
function markUnread(id) {
  state.unread.add(id);
  localStorage.setItem('tk.unread', JSON.stringify([...state.unread].slice(-500)));
  $(`#list li[data-id="${id}"]`)?.classList.add('unread');
  updateTitle();
}
function updateTitle() {
  const n = state.tickets.filter((t) => state.unread.has(t.id)).length;
  document.title = `${n ? `(${n}) ` : ''}Tickets · ${state.brand}`;
}

$('#list').onclick = (e) => {
  const li = e.target.closest('li[data-id]');
  if (li) location.hash = `#/t/${li.dataset.id}`;
};
$('#more').onclick = () => loadList(true).catch((e) => toast(e.message));

$('#tabs').onclick = (e) => {
  const b = e.target.closest('button[data-status]');
  if (!b) return;
  $$('#tabs button').forEach((x) => x.classList.toggle('on', x === b));
  state.status = b.dataset.status;
  loadList().catch((err) => toast(err.message));
};
$('#type-filter').onchange = (e) => { state.typeFilter = e.target.value; loadList().catch((err) => toast(err.message)); };
$('#prio-filter').onchange = (e) => { state.prioFilter = e.target.value; loadList().catch((err) => toast(err.message)); };
$('#sort').onchange = (e) => { state.sort = e.target.value; loadList().catch((err) => toast(err.message)); };
$('#search').oninput = debounce((e) => {
  state.search = e.target.value.trim();
  loadList().catch((err) => toast(err.message));
}, 250);

const loadStats = debounce(async () => {
  try {
    const s = await api('/api/stats');
    $('#s-open').textContent = s.open;
    $('#s-unclaimed').textContent = s.unclaimed;
    $('#s-urgent').textContent = s.urgent;
    $('#s-urgent').classList.toggle('hot', s.urgent > 0);
    $('#s-closed').textContent = s.closed24h;
  } catch { /* ignore */ }
}, 300);

// ---------- Routing ----------
function setView(view) {
  state.view = view;
  $('#empty').hidden = view !== 'empty';
  $('#ticket').hidden = view !== 'ticket';
  $('#analytics').hidden = view !== 'analytics';
  $('#settings').hidden = view !== 'settings';
  $('#app').classList.toggle('viewing', view !== 'empty');
  if (view === 'empty') renderHome();
  const nav = view === 'analytics' ? 'analytics' : view === 'settings' ? 'settings' : 'tickets';
  $$('#nav a').forEach((a) => a.classList.toggle('on', a.dataset.nav === nav));
  if (view !== 'ticket') {
    state.current = null;
    $$('#list li.active').forEach((li) => li.classList.remove('active'));
  }
}

function route() {
  const m = location.hash.match(/^#\/t\/(\d+)/);
  if (m) openTicket(Number(m[1]));
  else if (location.hash === '#/settings' && state.me?.isAdmin) openSettings();
  else if (location.hash === '#/analytics' && state.me?.isStaff) openAnalytics();
  else setView('empty');
}
window.addEventListener('hashchange', route);

// ---------- Ticket view ----------
async function openTicket(id) {
  let data;
  try {
    data = await api(`/api/tickets/${id}`);
  } catch (e) {
    toast(e.message);
    if (!state.current) location.hash = '#/';
    return;
  }
  const switching = state.current?.id !== id;
  if (switching && state.current) saveDraft();
  state.current = data.ticket;
  state.canHandle = data.canHandle;
  state.detail = { history: data.history, recent: data.recent, blacklisted: data.blacklisted, roster: data.roster };
  state.messages = data.messages;
  setView('ticket');
  markRead(id);
  $$('#list li').forEach((li) => li.classList.toggle('active', Number(li.dataset.id) === id));
  $(`#list li[data-id="${id}"]`)?.scrollIntoView({ block: 'nearest' });

  renderHeader();
  renderInfo();
  renderMessages(true);
  if (switching) {
    setMode('reply');
    input.value = localStorage.getItem(`tk.draft.${id}`) || '';
    autosize();
  }
  if (state.canHandle && data.ticket.status === 'open' && matchMedia('(min-width: 861px)').matches) input.focus();
}

function renderHeader() {
  const t = state.current;
  const open = t.status === 'open';
  const staff = state.canHandle;
  $('#t-no').innerHTML = `FILE #<b>${fileNo(t.id)}</b>${t.type_name ? ` · ${esc(typeLabel(t).toUpperCase())}` : ''}`;
  const subj = $('#t-subject');
  subj.textContent = t.subject;
  subj.classList.toggle('editable', staff);
  subj.title = staff ? 'Click to rename' : '';
  const meta = [
    `<span class="chip mono ${t.status}">${t.status}</span>`,
    prioChip(t.priority),
    open && !t.first_response_at ? waitChip(t, true) : '',
    t.claimed_by_name && open ? `<span class="chip claimed">Claimed by ${t.claimed_by === state.me.id ? 'you' : esc(t.claimed_by_name)}</span>` : '',
    `<span>by ${esc(t.user_name)}</span>`,
    `<span title="${esc(new Date(t.created_at).toLocaleString())}">opened ${ago(t.created_at)}${ago(t.created_at) === 'now' ? '' : ' ago'}</span>`,
    t.rating ? `<span>${stars(t.rating)}</span>` : '',
  ];
  $('#t-meta').innerHTML = meta.filter(Boolean).join('');

  $('#t-priority').hidden = !staff || !open;
  $('#t-priority').value = t.priority || 'normal';
  $('#t-transfer').hidden = !staff || !open || state.types.size < 2;
  $('#t-transfer').value = String(t.type_id);
  $('#claim').hidden = !staff || !open || t.claimed_by === state.me.id;
  $('#claim').textContent = t.claimed_by ? 'Take over' : 'Claim';
  $('#unclaim').hidden = !staff || !open || !t.claimed_by;
  $('#close').hidden = !staff || !open;
  $('#more-menu').hidden = false;
  $('#more-pop [data-act="rename"]').hidden = !staff;
  $('#t-download').href = `/api/tickets/${t.id}/transcript.html`;
  $('#composer').hidden = !staff || !open;
  const note = $('#closed-note');
  note.hidden = open && staff;
  note.innerHTML = open
    ? 'Reply in the Discord channel — only staff for this ticket type can reply here.'
    : `<b>Closed</b> ${t.closed_at ? esc(new Date(t.closed_at).toLocaleString()) : ''} by ${esc(t.closed_by || 'unknown')}${t.close_reason ? ` — ${esc(t.close_reason)}` : ''}`;
}

function renderInfo() {
  const t = state.current;
  const box = $('#t-info');
  if (!state.canHandle) { box.innerHTML = ''; $('#ticket').classList.add('no-info'); return; }
  $('#ticket').classList.toggle('no-info', localStorage.getItem('tk.info') === 'off');
  const h = state.detail?.history || {};
  const rows = [
    ['Type', esc(typeLabel(t) || '—')],
    ['Priority', esc(t.priority || 'normal')],
    ['Opened', esc(fmtDate(t.created_at))],
    ['First response', t.first_response_at ? dur(t.first_response_at - t.created_at) : (t.status === 'open' ? '<span class="chip warn">waiting</span>' : '—')],
    ['Messages', t.message_count],
  ];
  if (t.status === 'closed') rows.push(['Time to close', dur(t.closed_at - t.created_at)]);
  if (t.rating) rows.push(['Rating', stars(t.rating)]);
  const answers = (t.answers || []).length > 1
    ? `<section><h4>Form answers</h4><dl class="qa">${t.answers.map((a) => `<dt>${esc(a.q)}</dt><dd>${esc(a.a || '—')}</dd>`).join('')}</dl></section>` : '';
  const recent = (state.detail?.recent || []).map((r) => `<li><a href="#/t/${r.id}">#${fileNo(r.id)} · ${esc(r.subject)}</a><span class="chip mono ${r.status}">${r.status}</span></li>`).join('');
  box.innerHTML = `
    <section>
      <div class="who">${av(t.user_avatar, t.user_name)}
        <div><b>${esc(t.user_name)}</b><span class="file-no">${esc(t.user_id)}</span></div></div>
      <div class="chips" style="margin-top:8px">
        <span class="chip">${h.total || 1} ticket${h.total === 1 ? '' : 's'} total</span>
        ${h.open > 1 ? `<span class="chip warn">${h.open} open</span>` : ''}
        ${h.avg_rating ? `<span class="chip">avg ${Number(h.avg_rating).toFixed(1)} ★</span>` : ''}
        ${state.detail?.blacklisted ? '<span class="chip bad">blacklisted</span>' : ''}
      </div>
    </section>
    ${rosterSection(state.detail?.roster)}
    <section><h4>File</h4><dl class="kv">${rows.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join('')}</dl></section>
    ${answers}
    ${recent ? `<section><h4>Earlier tickets</h4><ul class="recent">${recent}</ul></section>` : ''}`;
}

// The opener's roster entry (staff only). Omitted when the roster link is off.
function rosterSection(r) {
  if (!r) return '';
  const m = r.member;
  if (!m) return '<section class="roster-card"><h4>Roster</h4><p class="hint">Not on the roster, or their Discord account is not linked to a roster entry.</p></section>';
  const rows = [
    ['Rank', esc(m.rank || '—')],
    ['Roster', esc(m.roster || '—')],
    ['Employee №', `<span class="file-no">${esc(m.emp || '—')}</span>`],
  ];
  if (m.clearance) rows.push(['Clearance', esc(m.clearance)]);
  if (m.joined) rows.push(['Joined', esc(m.joined)]);
  if (m.timezone) rows.push(['Time zone', esc(m.timezone)]);
  if (m.quota) rows.push(['Quota', esc(m.quota)]);
  if (m.activity) rows.push(['Activity', esc(m.activity)]);
  const chips = [
    m.loa ? `<span class="chip warn" title="${esc(`${m.loa.start} to ${m.loa.end}`)}">On LOA until ${esc(m.loa.end)}</span>` : '',
    m.strikes ? `<span class="chip bad">${m.strikes} strike${m.strikes === 1 ? '' : 's'}</span>` : '',
    ...(m.leadership || []).map((x) => `<span class="chip">★ ${esc(x)}</span>`),
    ...(m.depts || []).map((d) => `<span class="chip" title="${esc(d.dept)}">${esc(d.dept)} · ${esc(d.title)}</span>`),
    ...(m.tags || []).map((t) => `<span class="chip">${esc(t.tag)}</span>`),
  ].filter(Boolean).join('');
  const name = m.roblox || m.discord || m.emp;
  return `<section class="roster-card"><h4>Roster</h4>
    <div class="roster-name">${m.url ? `<a href="${esc(m.url)}" target="_blank" rel="noopener noreferrer">${esc(name)} ↗</a>` : esc(name)}</div>
    ${chips ? `<div class="chips" style="margin:6px 0 8px">${chips}</div>` : ''}
    <dl class="kv">${rows.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join('')}</dl></section>`;
}

function messageHtml(m, prev) {
  let html = '';
  if (!prev || new Date(prev.created_at).toDateString() !== new Date(m.created_at).toDateString()) {
    html += `<div class="day">${fmtDay(m.created_at)}</div>`;
  }
  if (!m.author_id) return `${html}<div class="sys" data-mid="${esc(m.id)}"><span>${esc(m.content)}</span><time>${fmtTime(m.created_at)}</time></div>`;
  const cont = prev && prev.author_id === m.author_id && !!prev.is_note === !!m.is_note && m.created_at - prev.created_at < 5 * 60_000 && !html;

  const atts = (m.attachments || [])
    .filter((a) => /^https:\/\//.test(a.url))
    .map((a) => (a.type || '').startsWith('image/')
      ? `<a href="${esc(a.url)}" target="_blank" rel="noopener noreferrer"><img src="${esc(a.url)}" alt="${esc(a.name)}" loading="lazy"></a>`
      : `<a class="file" href="${esc(a.url)}" target="_blank" rel="noopener noreferrer">📎 ${esc(a.name)}</a>`)
    .join('');

  const tag = m.is_note ? '<span class="m-tag">INTERNAL NOTE</span>' : m.is_staff ? '<span class="m-tag">STAFF</span>' : '';
  const cls = ['msg', cont ? 'cont' : '', m.is_note ? 'note' : '', m.deleted ? 'deleted' : ''].filter(Boolean).join(' ');
  return `${html}<div class="${cls}" data-mid="${esc(m.id)}">
    ${av(m.author_avatar, m.author_name)}
    <div class="m-body">
      ${cont ? '' : `<div class="m-head"><span class="m-name${m.is_staff ? ' staff' : ''}">${esc(m.author_name)}</span>${tag}<span class="m-time">${fmtTime(m.created_at)}${m.via_web && !m.is_note ? ' · via web' : ''}</span></div>`}
      ${m.content ? `<div class="m-text">${md(m.content)}${m.edited_at ? '<span class="m-edited">(edited)</span>' : ''}${m.deleted ? '<span class="m-edited">(deleted in Discord)</span>' : ''}</div>` : ''}
      ${atts ? `<div class="m-att">${atts}</div>` : ''}
    </div>
  </div>`;
}

function renderMessages(toBottom = false) {
  const box = $('#messages');
  const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 140;
  box.innerHTML = state.messages.map((m, i) => messageHtml(m, state.messages[i - 1])).join('')
    || '<div class="sys"><span>No messages yet.</span></div>';
  if (toBottom || nearBottom) box.scrollTop = box.scrollHeight;
}

function appendMessage(m) {
  if (state.messages.some((x) => x.id === m.id)) return;
  const box = $('#messages');
  const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 140;
  const prev = state.messages[state.messages.length - 1];
  state.messages.push(m);
  if (!prev) return renderMessages(true);
  box.insertAdjacentHTML('beforeend', messageHtml(m, prev));
  if (nearBottom || m.author_id === state.me.id) box.scrollTop = box.scrollHeight;
}

function replaceMessage(m) {
  const i = state.messages.findIndex((x) => x.id === m.id);
  if (i < 0) return;
  state.messages[i] = m;
  renderMessages();
}

$('#back').onclick = () => { location.hash = '#/'; };

// ---------- Ticket actions ----------
async function act(path, body, okText) {
  try {
    await post(`/api/tickets/${state.current.id}/${path}`, body);
    if (okText) toast(okText, true);
    return true;
  } catch (e) { toast(e.message); return false; }
}

$('#claim').onclick = async () => {
  const t = state.current;
  if (t.claimed_by && t.claimed_by !== state.me.id && !confirm(`${t.claimed_by_name} has claimed this ticket. Take it over?`)) return;
  act('claim', { force: !!t.claimed_by });
};
$('#unclaim').onclick = () => act('unclaim', {}, 'Released');
$('#t-priority').onchange = (e) => act('priority', { priority: e.target.value });
$('#t-transfer').onchange = async (e) => {
  const type = state.types.get(Number(e.target.value));
  if (!confirm(`Move this ticket to "${type?.name}"? Its team gets access and is pinged; the claim is released.`)) {
    e.target.value = String(state.current.type_id);
    return;
  }
  act('transfer', { type_id: Number(e.target.value) }, `Moved to ${type?.name}`);
};

function promptDialog(title, label, value) {
  const dlg = $('#prompt-dlg');
  $('[data-title]', dlg).textContent = title;
  $('[data-label]', dlg).textContent = label;
  dlg.querySelector('input').value = value || '';
  dlg.returnValue = '';
  dlg.showModal();
  dlg.querySelector('input').select();
  return new Promise((resolve) => dlg.addEventListener('close', () => resolve(dlg.returnValue === 'ok' ? dlg.querySelector('input').value.trim() : null), { once: true }));
}

async function rename() {
  if (!state.canHandle) return;
  const subject = await promptDialog('Rename ticket', 'Subject', state.current.subject);
  if (subject && subject !== state.current.subject) act('rename', { subject }, 'Renamed');
}
$('#t-subject').onclick = rename;

$('#close').onclick = () => {
  const dlg = $('#close-dlg');
  $('#close-no').textContent = `#${fileNo(state.current.id)}`;
  dlg.querySelector('textarea').value = '';
  dlg.returnValue = '';
  dlg.showModal();
};
$('#close-dlg').addEventListener('close', async (e) => {
  const dlg = e.target;
  if (dlg.returnValue !== 'ok' || !state.current) return;
  const reason = dlg.querySelector('textarea').value.trim();
  act('close', { reason }, 'Ticket closed');
});

// "More" menu
const morePop = $('#more-pop');
$('#more-menu').onclick = (e) => {
  e.stopPropagation();
  morePop.hidden = !morePop.hidden;
  $('#more-menu').setAttribute('aria-expanded', String(!morePop.hidden));
};
morePop.onclick = async (e) => {
  const b = e.target.closest('[data-act]');
  morePop.hidden = true;
  if (!b) return;
  if (b.dataset.act === 'rename') rename();
  if (b.dataset.act === 'info') {
    const tk = $('#ticket');
    if (matchMedia('(max-width: 1100px)').matches) tk.classList.toggle('show-info');
    else {
      const off = !tk.classList.contains('no-info');
      tk.classList.toggle('no-info', off);
      localStorage.setItem('tk.info', off ? 'off' : 'on');
    }
  }
  if (b.dataset.act === 'copy') {
    await navigator.clipboard?.writeText(`${location.origin}/#/t/${state.current.id}`).catch(() => {});
    toast('Link copied', true);
  }
};
document.addEventListener('click', (e) => {
  if (!e.target.closest('#more-pop, #more-menu')) morePop.hidden = true;
  if (!e.target.closest('.snip')) $('#snip-pop').hidden = true;
});

// ---------- Composer ----------
const input = $('#input');
const autosize = () => {
  input.style.height = 'auto';
  input.style.height = `${Math.min(input.scrollHeight, 220)}px`;
  $('#count').textContent = input.value.length > 1500 ? `${input.value.length} / 1900` : '';
};
function saveDraft() {
  if (!state.current) return;
  const key = `tk.draft.${state.current.id}`;
  if (input.value.trim()) localStorage.setItem(key, input.value); else localStorage.removeItem(key);
}
input.addEventListener('input', () => { autosize(); saveDraftSoon(); });
const saveDraftSoon = debounce(saveDraft, 400);
input.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); $('#composer').requestSubmit(); }
  if (e.key === 'Escape') input.blur();
});

function setMode(mode) {
  state.mode = mode;
  $$('#mode button').forEach((b) => b.classList.toggle('on', b.dataset.mode === mode));
  $('#composer').classList.toggle('note', mode === 'note');
  input.placeholder = mode === 'note'
    ? 'Write an internal note… only staff see this'
    : 'Reply in the ticket… (Enter to send, Shift+Enter for a new line)';
  $('#mode-hint').textContent = mode === 'note'
    ? 'Internal notes stay on the dashboard. They are never posted in Discord or shown to the opener.'
    : 'Posted in the Discord channel under your name.';
  $('#composer button[type=submit]').textContent = mode === 'note' ? 'Add note' : 'Send';
}
$('#mode').onclick = (e) => { const b = e.target.closest('[data-mode]'); if (b) { setMode(b.dataset.mode); input.focus(); } };

$('#composer').onsubmit = async (e) => {
  e.preventDefault();
  const content = input.value.trim();
  if (!content || !state.current) return;
  const btn = e.target.querySelector('button[type=submit]');
  btn.disabled = true;
  try {
    const { message } = await post(`/api/tickets/${state.current.id}/messages`, { content, note: state.mode === 'note' });
    input.value = '';
    localStorage.removeItem(`tk.draft.${state.current.id}`);
    autosize();
    appendMessage(message);
  } catch (err) {
    toast(err.message);
  } finally {
    btn.disabled = false;
    input.focus();
  }
};

// Saved replies picker
const snipPop = $('#snip-pop');
function renderSnipList(filter = '') {
  const f = filter.toLowerCase();
  const list = state.snippets.filter((s) => s.name.toLowerCase().includes(f) || s.content.toLowerCase().includes(f));
  $('[data-snip-list]', snipPop).innerHTML = list.length
    ? list.map((s, i) => `<button type="button" data-snip="${s.id}" class="${i === 0 ? 'hl' : ''}"><b>${esc(s.name)}</b><small>${esc(s.content)}</small></button>`).join('')
    : `<p class="hint" style="padding:8px 10px">${state.snippets.length ? 'No match.' : state.me.isAdmin ? 'No saved replies yet — add them in Settings.' : 'No saved replies yet.'}</p>`;
}
function insertSnippet(id) {
  const s = state.snippets.find((x) => x.id === Number(id));
  if (!s) return;
  const t = state.current;
  const text = s.content
    .replace(/\{user\}/g, t?.user_name || '')
    .replace(/\{staff\}/g, state.me.name)
    .replace(/\{ticket\}/g, t ? `#${t.id}` : '');
  const start = input.selectionStart ?? input.value.length;
  input.value = input.value.slice(0, start) + text + input.value.slice(input.selectionEnd ?? start);
  snipPop.hidden = true;
  autosize();
  input.focus();
}
$('#snip-btn').onclick = async () => {
  snipPop.hidden = !snipPop.hidden;
  if (!snipPop.hidden) {
    state.snippets = (await api('/api/snippets').catch(() => ({ snippets: state.snippets }))).snippets;
    const f = $('[data-snip-filter]', snipPop);
    f.value = '';
    renderSnipList();
    f.focus();
  }
};
$('[data-snip-filter]', snipPop).oninput = (e) => renderSnipList(e.target.value);
$('[data-snip-filter]', snipPop).onkeydown = (e) => {
  const items = $$('[data-snip]', snipPop);
  const i = items.findIndex((x) => x.classList.contains('hl'));
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    const j = Math.max(0, Math.min(items.length - 1, i + (e.key === 'ArrowDown' ? 1 : -1)));
    items.forEach((x, k) => x.classList.toggle('hl', k === j));
    items[j]?.scrollIntoView({ block: 'nearest' });
  }
  if (e.key === 'Enter') { e.preventDefault(); if (items[i]) insertSnippet(items[i].dataset.snip); }
  if (e.key === 'Escape') { snipPop.hidden = true; input.focus(); }
};
snipPop.onclick = (e) => { const b = e.target.closest('[data-snip]'); if (b) insertSnippet(b.dataset.snip); };

// ---------- Keyboard shortcuts ----------
let gPending = false;
document.addEventListener('keydown', (e) => {
  const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName) || document.activeElement?.isContentEditable;
  if ($('dialog[open]')) return;
  if (e.key === 'Escape' && !typing) {
    if (!morePop.hidden || !snipPop.hidden) { morePop.hidden = true; snipPop.hidden = true; return; }
    if (state.view !== 'empty') location.hash = '#/';
    return;
  }
  if (typing || e.metaKey || e.ctrlKey || e.altKey) {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); openPalette(); }
    return;
  }
  const k = e.key.toLowerCase();
  if (e.key === '?') { e.preventDefault(); $('#keys-dlg').showModal(); return; }
  if (gPending) {
    gPending = false;
    if (k === 'h') location.hash = '#/';
    if (k === 'a' && state.me?.isStaff) location.hash = '#/analytics';
    if (k === 's' && state.me?.isAdmin) location.hash = '#/settings';
    return;
  }
  if (k === 'g') { gPending = true; setTimeout(() => { gPending = false; }, 1200); return; }
  if (k === '/') { e.preventDefault(); $('#search').focus(); $('#search').select(); }
  if (k === 'j' || k === 'k') {
    if (!state.tickets.length) return;
    const i = state.tickets.findIndex((t) => t.id === state.current?.id);
    const j = i < 0 ? 0 : Math.max(0, Math.min(state.tickets.length - 1, i + (k === 'j' ? 1 : -1)));
    location.hash = `#/t/${state.tickets[j].id}`;
  }
  if ((k === 'r' || k === 'n') && state.view === 'ticket' && !$('#composer').hidden) {
    e.preventDefault();
    setMode(k === 'n' ? 'note' : 'reply');
    input.focus();
  }
});

// ---------- Desktop notifications ----------
function updateNotifyButton() {
  const on = state.notify && 'Notification' in window && Notification.permission === 'granted';
  $('#notify').setAttribute('aria-pressed', String(on));
  $('#notify').title = on ? 'Desktop notifications on' : 'Turn on desktop notifications for new tickets';
}
$('#notify').onclick = async () => {
  if (!('Notification' in window)) return toast('This browser does not support notifications');
  if (state.notify) { state.notify = false; }
  else {
    const p = Notification.permission === 'granted' ? 'granted' : await Notification.requestPermission();
    state.notify = p === 'granted';
    if (!state.notify) toast('Notifications are blocked for this site in your browser settings');
  }
  localStorage.setItem('tk.notify', state.notify ? '1' : '0');
  updateNotifyButton();
};
function notify(title, body, id) {
  if (!state.notify || !('Notification' in window) || Notification.permission !== 'granted') return;
  if (!document.hidden && state.current?.id === id) return;
  const n = new Notification(title, { body, icon: '/assets/img/seal.png', tag: `ticket-${id}` });
  n.onclick = () => { window.focus(); location.hash = `#/t/${id}`; n.close(); };
}

// ---------- Analytics ----------
const analytics = { days: 14, type: '' };
$('#a-range').onclick = (e) => {
  const b = e.target.closest('[data-days]');
  if (!b) return;
  analytics.days = Number(b.dataset.days);
  $$('#a-range button').forEach((x) => x.classList.toggle('on', x === b));
  loadAnalytics();
};
$('#a-type').onchange = (e) => { analytics.type = e.target.value; loadAnalytics(); };

function openAnalytics() {
  setView('analytics');
  loadAnalytics();
}

async function loadAnalytics() {
  const body = $('#a-body');
  if (!body.children.length) body.innerHTML = '<p class="a-empty">Adding up the figures…</p>';
  let d;
  try {
    const p = new URLSearchParams({ days: analytics.days, tz: new Date().getTimezoneOffset() });
    if (analytics.type) p.set('type', analytics.type);
    $('#a-export').href = `/api/analytics/export.csv?days=${analytics.days}${analytics.type ? `&type=${encodeURIComponent(analytics.type)}` : ''}`;
    d = await api(`/api/analytics?${p}`);
  } catch (e) { body.innerHTML = `<p class="a-empty">${esc(e.message)}</p>`; return; }
  renderAnalytics(d);
}

// One-series bar chart in the roster's "pulse" style. Each bar carries its tooltip text.
function pulse(points, { short = false, label = (p) => p.label, tip = (p) => p.tipText } = {}) {
  const max = Math.max(1, ...points.map((p) => p.v));
  const peak = points.reduce((a, b) => (b.v > a.v ? b : a), points[0]);
  const dense = points.length > 16;
  const every = points.length > 45 ? 7 : points.length > 20 ? 3 : points.length > 8 ? 2 : 1;
  return `<ol class="pulse${short ? ' short' : ''}${dense ? ' dense' : ''}">${points.map((p, i) => {
    const cls = [p.hi ? 'hi' : '', p === peak && p.v ? 'peak' : '', p.v ? '' : 'zero', (points.length - 1 - i) % every ? 'nolabel' : ''].join(' ');
    return `<li class="${cls}" data-tip="${esc(tip(p))}" aria-label="${esc(tip(p).replace(/\n/g, ': '))}"><i style="--v:${(p.v / max).toFixed(4)}" data-v="${p.v}"></i><span>${esc(label(p))}</span></li>`;
  }).join('')}</ol>`;
}

function renderAnalytics(d) {
  const t = d.totals;
  const dayFmt = (ts) => new Date(ts).toLocaleDateString([], { day: 'numeric', month: 'short' });
  const wkFmt = (ts) => new Date(ts).toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' });
  const last = d.series.length - 1;
  const opened = d.series.map((s, i) => ({ v: s.opened, hi: i === last, label: dayFmt(s.day), tipText: `${wkFmt(s.day)}\n${s.opened} opened · ${s.closed} closed` }));
  const closed = d.series.map((s, i) => ({ v: s.closed, hi: i === last, label: dayFmt(s.day), tipText: `${wkFmt(s.day)}\n${s.closed} closed · ${s.opened} opened` }));
  const nowH = new Date().getHours();
  const hours = d.hours.map((v, h) => ({ v, hi: h === nowH, label: `${String(h).padStart(2, '0')}`, tipText: `${String(h).padStart(2, '0')}:00–${String(h).padStart(2, '0')}:59\n${v} ticket${v === 1 ? '' : 's'} opened` }));
  const ratedTotal = d.ratingDist.reduce((a, b) => a + b, 0);
  const typeMax = Math.max(1, ...d.byType.map((x) => x.opened));
  const typeName = (x) => {
    const ty = state.types.get(x.type_id);
    return ty ? `${ty.emoji && !ty.emoji.startsWith('<') ? `${ty.emoji} ` : ''}${ty.name}` : (x.type_name || 'Unknown');
  };

  if (!t.opened && !t.closed && !t.open_now) {
    $('#a-body').innerHTML = `<p class="a-empty">No tickets in the last ${d.days} days.</p>`;
    return;
  }

  $('#a-body').innerHTML = `
    <dl class="a-figs">
      <div><dt>Opened</dt><dd>${t.opened}</dd><div class="sub">${(t.opened / d.days).toFixed(1)} a day</div></div>
      <div><dt>Closed</dt><dd>${t.closed}</dd><div class="sub">${t.open_now} open now</div></div>
      <div><dt>First response</dt><dd>${dur(t.avg_first_response)}</dd><div class="sub">average</div></div>
      <div><dt>Time to close</dt><dd>${dur(t.avg_resolution)}</dd><div class="sub">average</div></div>
      <div><dt>Rating</dt><dd>${t.avg_rating ? Number(t.avg_rating).toFixed(2) : '—'}<small>${t.avg_rating ? '/ 5' : ''}</small></dd><div class="sub">${t.ratings} rating${t.ratings === 1 ? '' : 's'}</div></div>
    </dl>

    <section class="a-block">
      <h3>Opened per day <small>${t.opened} in ${d.days} days</small></h3>
      ${pulse(opened)}
      <details><summary>Show as table</summary>
        <table class="tbl"><thead><tr><th>Day</th><th class="n">Opened</th><th class="n">Closed</th></tr></thead>
        <tbody>${d.series.map((s) => `<tr><td>${wkFmt(s.day)}</td><td class="n">${s.opened}</td><td class="n">${s.closed}</td></tr>`).join('')}</tbody></table>
      </details>
    </section>

    <section class="a-block">
      <h3>Closed per day <small>${t.closed} in ${d.days} days</small></h3>
      ${pulse(closed)}
    </section>

    <section class="a-block">
      <h3>By type <small>tickets opened</small></h3>
      <table class="tbl"><thead><tr><th>Type</th><th style="width:40%">Opened</th><th class="n">First response</th><th class="n">Rating</th></tr></thead>
      <tbody>${d.byType.map((x) => `<tr><td>${esc(typeName(x))}</td>
        <td><div class="hbar"><i style="--v:${(x.opened / typeMax).toFixed(4)}"></i><b>${x.opened}</b></div></td>
        <td class="n">${dur(x.avg_first_response)}</td><td class="n">${x.avg_rating ? Number(x.avg_rating).toFixed(1) : '—'}</td></tr>`).join('') || '<tr><td colspan="4" class="hint">No tickets opened.</td></tr>'}</tbody></table>
    </section>

    <section class="a-block">
      <h3>When tickets come in <small>by hour, your time</small></h3>
      ${pulse(hours, { short: true })}
    </section>

    <section class="a-block">
      <h3>Ratings <small>${ratedTotal} received</small></h3>
      <table class="tbl"><tbody>${[5, 4, 3, 2, 1].map((n) => {
        const c = d.ratingDist[n - 1];
        return `<tr><td style="width:96px">${stars(n)}</td><td><div class="hbar"><i style="--v:${ratedTotal ? (c / ratedTotal).toFixed(4) : 0}"></i><b>${c}</b></div></td></tr>`;
      }).join('')}</tbody></table>
    </section>

    <section class="a-block wide">
      <h3>Staff <small>last ${d.days} days</small></h3>
      <table class="tbl"><thead><tr><th>Staff member</th><th class="n">Replies</th><th class="n">Notes</th><th class="n">Claimed</th><th class="n">Closed</th></tr></thead>
      <tbody>${d.staff.map((s) => `<tr><td><span class="who">${av(s.avatar, s.name || s.id)}${esc(s.name || s.id)}</span></td>
        <td class="n">${s.replies}</td><td class="n">${s.notes}</td><td class="n">${s.claimed}</td><td class="n">${s.closed}</td></tr>`).join('') || '<tr><td colspan="5" class="hint">No staff activity yet.</td></tr>'}</tbody></table>
    </section>`;
}

// Tooltip for any [data-tip] mark
const tip = $('#tip');
document.addEventListener('pointerover', (e) => {
  const el = e.target.closest('[data-tip]');
  if (!el) { tip.hidden = true; return; }
  const [head, ...rest] = el.dataset.tip.split('\n');
  tip.innerHTML = `<b>${esc(head)}</b>${esc(rest.join(' '))}`;
  tip.hidden = false;
  const r = el.getBoundingClientRect();
  const w = tip.offsetWidth;
  tip.style.left = `${Math.max(8, Math.min(innerWidth - w - 8, r.left + r.width / 2 - w / 2))}px`;
  tip.style.top = `${Math.max(8, r.top - tip.offsetHeight - 8)}px`;
});

// ---------- Settings (Manage Server only) ----------
const settings = { userNames: {}, meta: null, values: null, types: [], panels: [], snippets: [], blacklist: [], roster: null, editing: null, editingSnippet: null, editingPanel: null, tab: 'general' };
const STYLE_NAMES = { Primary: 'Blurple', Secondary: 'Grey', Success: 'Green', Danger: 'Red' };
const roleById = (id) => settings.meta.roles.find((r) => r.id === id);
const roleColor = (r) => (r && r.color !== '#000000' ? r.color : '#99aab5');

$('#s-tabs').onclick = (e) => {
  const b = e.target.closest('[data-tab]');
  if (!b) return;
  settings.tab = b.dataset.tab;
  $$('#s-tabs button').forEach((x) => x.classList.toggle('on', x === b));
  $$('[data-pane]').forEach((p) => (p.hidden = p.dataset.pane !== settings.tab));
  if (settings.tab === 'system') renderSystem();
  if (settings.tab === 'roster') loadRoster().then(renderRoster).catch((err) => toast(err.message));
};

async function openSettings() {
  setView('settings');
  try {
    const [meta, g, t, p, s, b] = await Promise.all([api('/api/admin/meta'), api('/api/admin/settings'), api('/api/admin/types'), api('/api/admin/panels'), api('/api/snippets'), api('/api/admin/blacklist')]);
    Object.assign(settings, { meta, values: g.values, fields: g.fields, types: t.types, panels: p.panels, snippets: s.snippets, blacklist: b.entries, editing: null, editingSnippet: null, editingPanel: null });
  } catch (e) { toast(e.message); return; }
  await loadUserNames();
  await loadRoster().catch(() => {});
  if (!settings.meta.ready) toast('The bot is still connecting to Discord — roles and channels will appear in a moment');
  renderGeneral();
  renderTypes();
  renderPanels();
  renderSnippets();
  renderBlacklist();
  renderRoster();
}

// ---- Pick-or-paste ID fields (roles, categories, channels) ----
// The field shows "#name · id". On save we take the ID out of it, or match a name exactly; a bare pasted ID always works.
const PICK = {
  role: { list: () => settings.meta.roles, pre: '@', dl: 'dl-roles' },
  category: { list: () => settings.meta.categories, pre: '', dl: 'dl-categories' },
  channel: { list: () => settings.meta.channels, pre: '#', dl: 'dl-channels' },
};
const pickLabel = (kind, id) => {
  if (!id) return '';
  const x = PICK[kind].list().find((y) => y.id === id);
  return x ? `${PICK[kind].pre}${x.name} · ${id}` : id;
};
function fillDatalists() {
  for (const k of Object.keys(PICK)) {
    const dl = document.getElementById(PICK[k].dl);
    if (dl) dl.innerHTML = PICK[k].list().map((x) => `<option value="${esc(pickLabel(k, x.id))}"></option>`).join('');
  }
}
// Returns { id } (null when empty) or { error }.
function pickValue(kind, raw, what) {
  const v = String(raw || '').trim();
  if (!v) return { id: null };
  const m = v.match(/\d{17,20}/);
  if (m) return { id: m[0] };
  const name = v.replace(/^[@#]/, '').toLowerCase();
  const hit = PICK[kind].list().filter((x) => x.name.toLowerCase() === name);
  if (hit.length === 1) return { id: hit[0].id };
  return { error: hit.length ? `More than one ${kind} is called “${v}” — paste its ID instead (${what})` : `No ${kind} called “${v}” — pick one from the list or paste its ID (${what})` };
}
const pickWarn = (kind, id) => (id && !PICK[kind].list().some((x) => x.id === id) ? ' <span class="chip warn">not found in the server</span>' : '');

// ---- General settings ----
function renderTodo() {
  const v = settings.values;
  const todo = [];
  if (!settings.types.length) todo.push('Create a ticket type (Ticket types tab).');
  else if (!settings.types.some((t) => t.enabled)) todo.push('Enable at least one ticket type.');
  if (!v.staffRoleId && settings.types.some((t) => !t.role_ids.length && !t.user_ids?.length && !t.roster_rule)) todo.push('Some ticket types have no handling roles or people and there is no head staff role, so only admins will see those tickets.');
  if (!settings.panels.length) todo.push('Create a panel (Panels tab).');
  $('#setup-todo').innerHTML = todo.length ? `<div class="sheet todo"><b>Still to do</b><ul>${todo.map((x) => `<li>${x}</li>`).join('')}</ul></div>` : '';
}

function renderGeneral() {
  const f = $('#general-form');
  const v = settings.values;
  fillDatalists();
  f.elements.staffRoleId.value = pickLabel('role', v.staffRoleId);
  f.elements.categoryId.value = pickLabel('category', v.categoryId);
  f.elements.logChannelId.value = pickLabel('channel', v.logChannelId);
  for (const k of ['maxOpen', 'closeDelaySeconds', 'autoCloseHours', 'autoCloseGraceHours', 'remindAfterMinutes', 'channelNameTemplate', 'brandName', 'embedColor', 'panelTitle', 'panelDescription', 'welcomeMessage', 'defaultQuestion']) {
    f.elements[k].value = v[k] ?? '';
  }
  for (const k of ['dmOnClose', 'dmTranscript', 'ratings']) f.elements[k].checked = !!v[k];
  namePreview();
  f.elements.brandName.placeholder = settings.meta.guildName || 'Server name';
  $('[data-color-pick]', f).value = v.embedColor;
  f.querySelector('[data-saved]').textContent = '';
  renderTodo();
}

// Live preview of the channel name template (same rules as the bot).
function namePreview() {
  const f = $('#general-form');
  const slug = (x) => String(x).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 20);
  const typeName = settings.types[0]?.name || 'support';
  const out = (f.elements.channelNameTemplate.value.trim() || '{type}-{number}')
    .replace(/\{type\}/g, slug(typeName)).replace(/\{number\}/g, '0042').replace(/\{user\}/g, 'alex')
    .toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/-{2,}/g, '-').replace(/^-|-$/g, '');
  $('[data-name-preview]', f).textContent = `#${out.slice(0, 100)}`;
}
$('#general-form').elements.channelNameTemplate.addEventListener('input', namePreview);

$('#general-form [data-color-pick]').oninput = (e) => { $('#general-form').elements.embedColor.value = e.target.value; };
$('#general-form').elements.embedColor.oninput = (e) => {
  const c = e.target.value.trim().replace(/^#?/, '#');
  if (/^#[0-9a-f]{6}$/i.test(c)) $('#general-form [data-color-pick]').value = c.toLowerCase();
};
$('#general-form').onsubmit = async (e) => {
  e.preventDefault();
  const F = e.target.elements;
  const body = {};
  for (const [k, kind, what] of [['staffRoleId', 'role', 'head staff role'], ['categoryId', 'category', 'default category'], ['logChannelId', 'channel', 'transcript channel']]) {
    const r = pickValue(kind, F[k].value, what);
    if (r.error) { toast(r.error); F[k].focus(); return; }
    body[k] = r.id;
  }
  body.brandName = F.brandName.value.trim() || null;
  for (const k of ['maxOpen', 'closeDelaySeconds', 'autoCloseHours', 'autoCloseGraceHours', 'remindAfterMinutes']) body[k] = Number(F[k].value);
  for (const k of ['dmOnClose', 'dmTranscript', 'ratings']) body[k] = F[k].checked;
  body.channelNameTemplate = F.channelNameTemplate.value.trim() || null;
  for (const k of ['embedColor', 'panelTitle', 'panelDescription', 'defaultQuestion']) body[k] = F[k].value.trim() || null; // empty = default
  body.welcomeMessage = F.welcomeMessage.value.trim(); // empty = no line
  const btn = e.target.querySelector('button[type=submit]');
  btn.disabled = true;
  try {
    const r = await api('/api/admin/settings', { method: 'PUT', body: JSON.stringify(body) });
    settings.values = r.values;
    setBrand(r.brandName);
    settings.meta.staffRoleId = r.values.staffRoleId;
    renderGeneral();
    renderTypes();
    e.target.querySelector('[data-saved]').textContent = 'Saved';
    toast('Settings saved', true);
  } catch (err) { toast(err.message); }
  finally { btn.disabled = false; }
};

// Names for the user IDs set on ticket types (shown on chips).
async function loadUserNames() {
  const ids = [...new Set(settings.types.flatMap((t) => t.user_ids || []))].filter((id) => !settings.userNames[id]);
  for (let i = 0; i < ids.length; i += 25) {
    const r = await api(`/api/admin/users?ids=${ids.slice(i, i + 25).join(',')}`).catch(() => null);
    for (const u of r?.users || []) if (u.name) settings.userNames[u.id] = u.name;
  }
}

async function reloadTypes() {
  settings.types = (await api('/api/admin/types')).types;
  await loadUserNames();
  await loadTypes();
  renderTypes();
  renderTodo();
}

function rolesChips(t) {
  const staffId = settings.meta.staffRoleId;
  const staff = staffId && roleById(staffId);
  const chips = t.role_ids.filter((id) => id !== staffId).map((id) => {
    const r = roleById(id);
    return r
      ? `<span class="chip"><span class="dot" style="background:${esc(roleColor(r))}"></span>${esc(r.name)}</span>`
      : '<span class="chip warn">deleted role</span>';
  });
  for (const id of t.user_ids || []) chips.push(`<span class="chip" title="Person with access · ${esc(id)}">👤 ${esc(settings.userNames[id] || id)}</span>`);
  if (t.roster_rule) chips.push(`<span class="chip${settings.roster?.configured ? '' : ' warn'}" title="Roster members who also get these tickets">🎖 ${esc(ruleText(t.roster_rule))}${settings.roster?.configured ? ` · ${t.roster_matches} member${t.roster_matches === 1 ? '' : 's'}` : ' · roster link off'}</span>`);
  if (staff) chips.push(`<span class="chip" title="Head staff role always has access">★ ${esc(staff.name)}</span>`);
  else if (!chips.length) chips.push('<span class="chip warn" title="Set roles here or a head staff role under General">admins only</span>');
  return chips.join('');
}

function catChip(t) {
  if (!t.category_id) return '<span class="chip">Default category</span>';
  const c = settings.meta.categories.find((x) => x.id === t.category_id);
  return c ? `<span class="chip">▸ ${esc(c.name)}</span>` : '<span class="chip warn">deleted category</span>';
}

function logChip(t) {
  if (!t.log_channel_id) return '';
  const c = settings.meta.channels.find((x) => x.id === t.log_channel_id);
  return c ? `<span class="chip" title="Transcripts go here">📜 #${esc(c.name)}</span>` : '<span class="chip warn">transcript channel missing</span>';
}

function typeRow(t, idx) {
  const qn = t.questions?.length || 1;
  return `<li class="${t.enabled ? '' : 'off'}" data-id="${t.id}">
    <div class="row-emoji">${emojiHtml(t.emoji) || '🎫'}</div>
    <div class="row-main">
      <div class="row-name">${esc(t.name)}
        ${t.enabled ? '' : '<span class="chip mono">disabled</span>'}
        ${t.open_count ? `<span class="chip open">${t.open_count} open</span>` : ''}</div>
      ${t.description ? `<div class="row-desc">${esc(t.description)}</div>` : ''}
      <div class="chips" style="margin-top:4px">${rolesChips(t)}${catChip(t)}${logChip(t)}<span class="chip">${qn + 1} form field${qn ? 's' : ''}</span></div>
    </div>
    <div class="row-actions">
      <button class="btn" data-act="up" ${idx === 0 ? 'disabled' : ''} title="Move up" aria-label="Move up">↑</button>
      <button class="btn" data-act="down" ${idx === settings.types.length - 1 ? 'disabled' : ''} title="Move down" aria-label="Move down">↓</button>
      <button class="btn" data-act="edit">Edit</button>
      <button class="btn danger" data-act="delete">Delete</button>
    </div>
  </li>`;
}

function questionRow(qq = {}) {
  return `<div class="question">
    <input class="field" data-q="label" maxlength="45" placeholder="Question (e.g. Your Roblox username)" value="${esc(qq.label || '')}">
    <input class="field" data-q="placeholder" maxlength="100" placeholder="Hint (optional)" value="${esc(qq.placeholder || '')}">
    <select class="field" data-q="style"><option value="paragraph" ${qq.style !== 'short' ? 'selected' : ''}>Long</option><option value="short" ${qq.style === 'short' ? 'selected' : ''}>Short</option></select>
    <label class="check"><input type="checkbox" data-q="required" ${qq.required !== false ? 'checked' : ''}> Required</label>
    <button class="btn sm" type="button" data-q-remove aria-label="Remove question">✕</button>
  </div>`;
}

function editorHtml(t) {
  const { roles, staffRoleId } = settings.meta;
  const v = t || { name: '', emoji: '', description: '', role_ids: [], user_ids: [], roster_rule: null, category_id: '', log_channel_id: '', style: 'Primary', enabled: true, questions: null };
  const staff = staffRoleId && roleById(staffRoleId);
  const qs = v.questions?.length ? v.questions : [{ label: settings.values?.defaultQuestion || '', style: 'paragraph', required: true }];
  return `<form class="editor form sheet" id="type-form">
    <h3>${t ? `Edit “${esc(t.name)}”` : 'New ticket type'}</h3>
    <div class="grid2">
      <label>Name <input name="name" class="field" maxlength="80" required value="${esc(v.name)}" placeholder="e.g. Billing"></label>
      <label>Emoji <input name="emoji" class="field" maxlength="64" value="${esc(v.emoji || '')}" placeholder="💳 or <:name:id>"></label>
    </div>
    <label>Short description (shown on the panel)
      <input name="description" class="field" maxlength="100" value="${esc(v.description || '')}" placeholder="Payments, refunds and invoices"></label>
    <div class="grid2">
      <label>Category for new ticket channels
        <input name="category_id" class="field" list="dl-categories" autocomplete="off" value="${esc(pickLabel('category', v.category_id))}" placeholder="Empty = default (General tab)">${pickWarn('category', v.category_id)}</label>
      <label>Transcript channel
        <input name="log_channel_id" class="field" list="dl-channels" autocomplete="off" value="${esc(pickLabel('channel', v.log_channel_id))}" placeholder="Empty = default (General tab)">${pickWarn('channel', v.log_channel_id)}</label>
    </div>
    <label>Button colour
      <select name="style" class="field">${Object.entries(STYLE_NAMES).map(([k, n]) => `<option value="${k}" ${k === v.style ? 'selected' : ''}>${n}</option>`).join('')}</select></label>
    <div>
      <p class="hint" style="margin-bottom:6px">Roles that handle this type — they're pinged on new tickets and can see, reply, claim and close them.
        ${staff ? `<b>${esc(staff.name)}</b> (head staff) always has access too.` : 'No head staff role is set (General tab), so if you pick none, only admins can handle this type.'}</p>
      <div class="role-picker">
        <input type="search" placeholder="Filter roles…" data-role-filter>
        <div class="role-list">
          ${roles.filter((r) => r.id !== staffRoleId).map((r) => `<label data-name="${esc(r.name.toLowerCase())}">
            <input type="checkbox" name="role" value="${r.id}" ${v.role_ids.includes(r.id) ? 'checked' : ''}>
            <span class="dot" style="background:${esc(roleColor(r))}"></span>${esc(r.name)}</label>`).join('') || '<div class="hint" style="padding:6px">No roles found.</div>'}
        </div>
      </div>
    </div>
    <div>
      <p class="hint" style="margin-bottom:6px">People — specific members who are added to every ticket of this type, pinged when one opens, and can handle it like staff (up to 25).</p>
      <div class="people" data-people>
        <div class="chips" data-people-chips></div>
        <div class="people-search">
          <input type="search" class="field" data-people-q placeholder="Search a name, or paste a user ID and press Enter" autocomplete="off">
          <div class="people-results" data-people-results hidden></div>
        </div>
      </div>
    </div>
    ${rosterRuleHtml(v.roster_rule)}
    <div>
      <p class="hint" style="margin-bottom:6px">Form questions — asked after “Subject” when someone opens this type (up to 4).</p>
      <div class="questions" data-questions>${qs.map(questionRow).join('')}</div>
      <button class="linkish" type="button" data-q-add style="margin-top:8px">+ Add a question</button>
    </div>
    <label class="check"><input type="checkbox" name="enabled" ${v.enabled ? 'checked' : ''}> Enabled (shown on the panel)</label>
    <div class="preview">Button preview <span class="preview-btn" data-preview></span></div>
    <div class="form-actions">
      <button class="btn solid" type="submit">${t ? 'Save changes' : 'Create type'}</button>
      <button class="btn" type="button" data-act="cancel">Cancel</button>
    </div>
  </form>`;
}

// "Rank 6+ · Management · DMO, CPM · pinged"
function ruleText(r) {
  if (!r) return '';
  const rank = r.minRank != null ? (settings.roster?.options?.ranks.find((x) => x.no === r.minRank)?.name || `Rank ${r.minRank}`) : '';
  return [rank && `${rank}+`, r.rosters?.join(', '), r.depts?.join(', '), r.ping && 'pinged'].filter(Boolean).join(' · ') || 'Roster';
}

// Ticket type editor: roster members who also get this type (by rank, roster, department).
function rosterRuleHtml(rule) {
  const R = settings.roster;
  if (!R?.configured) {
    return `<div><p class="hint" style="margin-bottom:6px">Roster access — open this type up to roster members by rank, roster or department. Connect the roster first (Roster tab).</p>
      ${rule ? `<p class="hint"><span class="chip warn">Saved rule kept: ${esc(ruleText(rule))}</span></p>` : ''}</div>`;
  }
  const r = rule || { minRank: null, rosters: [], depts: [], ping: false };
  const o = R.options || { ranks: [], rosters: [], depts: [] };
  const box = (name, val, on) => `<label class="check"><input type="checkbox" name="${name}" value="${esc(val)}" ${on ? 'checked' : ''}> ${esc(val)}</label>`;
  return `<fieldset class="roster-rule" data-roster-rule>
    <legend>Roster access</legend>
    <p class="hint">Roster members who match <b>every</b> condition you set also get this type, like its roles and people: they can see, reply, claim and close its tickets. Leave all empty for none. Members need their Discord account linked on the roster.</p>
    <div class="grid2">
      <label>Lowest rank
        <select name="rr_minRank" class="field"><option value="">Any rank</option>${o.ranks.map((k) => `<option value="${k.no}" ${r.minRank === k.no ? 'selected' : ''}>${esc(k.name)} and above</option>`).join('')}</select></label>
      <div><span class="hint">Roster</span><div class="rr-boxes">${o.rosters.map((x) => box('rr_roster', x, r.rosters.includes(x))).join('') || '<span class="hint">None synced yet.</span>'}</div></div>
    </div>
    <div><span class="hint">Department (any of)</span><div class="rr-boxes">${o.depts.map((x) => box('rr_dept', x, r.depts.includes(x))).join('') || '<span class="hint">No departments synced.</span>'}</div></div>
    <label class="check"><input type="checkbox" name="rr_ping" ${r.ping ? 'checked' : ''}> Ping them on new tickets (the first 40), like the type's people</label>
    <p class="hint" data-rr-count></p>
  </fieldset>`;
}
function readRule(form) {
  if (!form.querySelector('[data-roster-rule]')) return undefined; // link off: keep whatever is saved
  const F = form.elements;
  return {
    minRank: F.rr_minRank.value === '' ? null : Number(F.rr_minRank.value),
    rosters: [...form.querySelectorAll('input[name=rr_roster]:checked')].map((x) => x.value),
    depts: [...form.querySelectorAll('input[name=rr_dept]:checked')].map((x) => x.value),
    ping: F.rr_ping.checked,
  };
}

function renderTypes() {
  $('#types-count').textContent = `${settings.types.length} of 25`;
  $('#type-editor-slot').innerHTML = settings.editing === 'new' ? editorHtml(null) : '';
  $('#types').innerHTML = settings.types.length
    ? settings.types.map((t, idx) => (settings.editing === t.id ? `<li>${editorHtml(t)}</li>` : typeRow(t, idx))).join('')
    : '<li class="empty-row">No ticket types yet — create one to get started.</li>';
  $('#new-type').disabled = settings.editing !== null || settings.types.length >= 25;
  if (settings.editing !== null) bindEditor();
}

function bindEditor() {
  const form = $('#type-form');
  const F = form.elements;
  const preview = form.querySelector('[data-preview]');
  const qBox = form.querySelector('[data-questions]');
  const updatePreview = () => {
    preview.className = `preview-btn ${F.style.value}`;
    preview.innerHTML = `${emojiHtml(F.emoji.value.trim())} ${esc(F.name.value.trim() || 'Name')}`;
    form.querySelector('[data-q-add]').hidden = qBox.children.length >= 4;
  };
  form.addEventListener('input', updatePreview);
  updatePreview();
  form.querySelector('[data-role-filter]').oninput = (e) => {
    const f = e.target.value.toLowerCase();
    form.querySelectorAll('.role-list label').forEach((l) => (l.hidden = !l.dataset.name.includes(f)));
  };
  form.querySelector('[data-q-add]').onclick = () => {
    if (qBox.children.length < 4) qBox.insertAdjacentHTML('beforeend', questionRow({ style: 'short' }));
    updatePreview();
    qBox.lastElementChild?.querySelector('input')?.focus();
  };
  qBox.onclick = (e) => { if (e.target.closest('[data-q-remove]')) { e.target.closest('.question').remove(); updatePreview(); } };
  // People picker
  const people = [...(settings.types.find((x) => x.id === settings.editing)?.user_ids || [])];
  const chipsEl = form.querySelector('[data-people-chips]');
  const qEl = form.querySelector('[data-people-q]');
  const resEl = form.querySelector('[data-people-results]');
  const drawPeople = () => {
    chipsEl.innerHTML = people.map((id) => `<span class="chip" title="${esc(id)}">👤 ${esc(settings.userNames[id] || id)}
      <button type="button" class="chip-x" data-person-remove="${esc(id)}" aria-label="Remove">✕</button></span>`).join('')
      || '<span class="hint">Nobody yet.</span>';
  };
  const addPerson = (u) => {
    if (!u?.id || people.includes(u.id)) return;
    if (people.length >= 25) { toast('Up to 25 people per type'); return; }
    if (u.name) settings.userNames[u.id] = u.name;
    people.push(u.id);
    drawPeople();
  };
  chipsEl.onclick = (e) => {
    const b = e.target.closest('[data-person-remove]');
    if (b) { people.splice(people.indexOf(b.dataset.personRemove), 1); drawPeople(); }
  };
  let searchTimer = null; let lastResults = [];
  const search = async () => {
    const term = qEl.value.trim();
    if (term.length < 2) { resEl.hidden = true; return; }
    try {
      const r = await api(`/api/admin/members?q=${encodeURIComponent(term)}`);
      if (qEl.value.trim() !== term) return;
      lastResults = r.members;
      resEl.innerHTML = r.members.length
        ? r.members.map((m, i) => `<button type="button" data-pick-person="${i}">${m.avatar ? `<img src="${esc(m.avatar)}" alt="">` : ''}<b>${esc(m.name)}</b>${m.username ? ` <span class="hint">@${esc(m.username)}</span>` : ''}</button>`).join('')
        : '<div class="hint" style="padding:6px 8px">No members found — try pasting their user ID.</div>';
      resEl.hidden = false;
    } catch (err) { toast(err.message); }
  };
  qEl.oninput = () => { clearTimeout(searchTimer); searchTimer = setTimeout(search, 300); };
  qEl.onkeydown = async (e) => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    const id = qEl.value.match(/\d{17,20}/)?.[0];
    if (id) {
      const r = await api(`/api/admin/users?ids=${id}`).catch(() => null);
      addPerson(r?.users?.[0] || { id });
    } else if (lastResults.length === 1) addPerson(lastResults[0]);
    else return;
    qEl.value = ''; resEl.hidden = true;
  };
  resEl.onclick = (e) => {
    const b = e.target.closest('[data-pick-person]');
    if (!b) return;
    addPerson(lastResults[Number(b.dataset.pickPerson)]);
    qEl.value = ''; resEl.hidden = true; qEl.focus();
  };
  drawPeople();

  // Roster rule: how many members it matches, as it's edited.
  const rr = form.querySelector('[data-roster-rule]');
  if (rr) {
    const countEl = rr.querySelector('[data-rr-count]');
    const count = debounce(async () => {
      try {
        const out = await post('/api/admin/roster/preview', { rule: readRule(form) });
        const max = settings.roster.maxRuleUsers;
        countEl.innerHTML = !out.rule ? 'No roster rule.'
          : `Matches <b>${out.count}</b> member${out.count === 1 ? '' : 's'} right now.${out.count > max ? ` <span class="chip warn">Only the first ${max} get access — use a Discord role for groups this big</span>` : ''}`;
      } catch (err) { countEl.textContent = err.message; }
    }, 250);
    rr.addEventListener('change', count);
    count();
  }

  F.name.focus();
  form.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  form.onsubmit = async (e) => {
    e.preventDefault();
    const questions = $$('.question', qBox).map((row) => ({
      label: $('[data-q="label"]', row).value.trim(),
      placeholder: $('[data-q="placeholder"]', row).value.trim(),
      style: $('[data-q="style"]', row).value,
      required: $('[data-q="required"]', row).checked,
    })).filter((x) => x.label);
    // Just the untouched default question → store none, so the type follows the default if it changes later.
    const dq = settings.values?.defaultQuestion;
    if (questions.length === 1 && questions[0].label === dq && questions[0].style === 'paragraph' && questions[0].required && !questions[0].placeholder) questions.length = 0;
    const cat = pickValue('category', F.category_id.value, 'category');
    const log = pickValue('channel', F.log_channel_id.value, 'transcript channel');
    const bad = cat.error || log.error;
    if (bad) { toast(bad); return; }
    const body = {
      name: F.name.value, emoji: F.emoji.value, description: F.description.value,
      category_id: cat.id, log_channel_id: log.id, user_ids: people, style: F.style.value, enabled: F.enabled.checked,
      role_ids: [...form.querySelectorAll('input[name=role]:checked')].map((x) => x.value),
      questions,
    };
    const rule = readRule(form);
    if (rule !== undefined) body.roster_rule = rule;
    const editingId = settings.editing;
    try {
      if (editingId === 'new') await post('/api/admin/types', body);
      else await api(`/api/admin/types/${editingId}`, { method: 'PUT', body: JSON.stringify(body) });
      settings.editing = null;
      await reloadTypes();
      renderList();
      toast(editingId === 'new' ? 'Ticket type created' : 'Saved', true);
    } catch (err) { toast(err.message); }
  };
}

$('#new-type').onclick = () => { settings.editing = 'new'; renderTypes(); };

$('[data-pane="types"]').addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-act]');
  if (!btn) return;
  const act = btn.dataset.act;
  if (act === 'cancel') { settings.editing = null; renderTypes(); return; }
  const id = Number(btn.closest('li[data-id]')?.dataset.id);
  const type = settings.types.find((t) => t.id === id);
  if (!type) return;
  try {
    if (act === 'edit') { settings.editing = id; renderTypes(); return; }
    if (act === 'up' || act === 'down') await post(`/api/admin/types/${id}/move`, { dir: act });
    if (act === 'delete') {
      const msg = `Delete "${type.name}"?` + (type.open_count ? `\n\n${type.open_count} open ticket(s) will stay open, but only head staff will be able to handle them.` : '');
      if (!confirm(msg)) return;
      await api(`/api/admin/types/${id}`, { method: 'DELETE' });
      toast('Ticket type deleted', true);
    }
    await reloadTypes();
  } catch (err) { toast(err.message); }
});

// ---- Panels ----
const typeName = (id) => settings.types.find((t) => t.id === id)?.name;

function panelRow(p) {
  const names = p.types.map(typeName).filter(Boolean);
  return `<li data-panel-id="${esc(p.message_id)}">
    <div class="swatch" style="background:${esc(p.color || settings.values.embedColor)}"></div>
    <div class="row-main">
      <div class="row-name">${esc(p.title || settings.values.panelTitle)} <span class="chip mono">#${esc(p.channel_name)}</span></div>
      <div class="chips" style="margin-top:4px"><span class="chip">${p.mode === 'select' ? '▾ Dropdown' : '▭ Buttons'}</span>
        ${names.length ? names.map((n) => `<span class="chip">${esc(n)}</span>`).join('') : '<span class="chip warn">no ticket types</span>'}</div>
    </div>
    <div class="row-actions"><button class="btn" data-panel-edit>Edit</button><button class="btn danger" data-panel-del>Delete</button></div>
  </li>`;
}

function panelEditorHtml(p) {
  const v = p || { channel_id: '', title: '', description: '', mode: 'select', placeholder: '', color: '', footer: '', show_list: false, type_ids: [] };
  const chosen = new Set(v.type_ids || p?.types || []);
  return `<form class="editor form sheet" id="panel-form">
    <h3>${p ? 'Edit panel' : 'New panel'}</h3>
    <div class="panel-edit">
      <div class="panel-fields">
        ${p ? `<p class="hint">Posted in <b>#${esc(p.channel_name)}</b>. To move it, create a new panel there and delete this one.</p>`
          : `<label>Channel <input name="channel_id" class="field" list="dl-channels" autocomplete="off" required placeholder="Pick a channel or paste its ID"></label>`}
        <label>Title <input name="title" class="field" maxlength="256" value="${esc(v.title || '')}" placeholder="${esc(settings.values.panelTitle)}"></label>
        <label>Text <textarea name="description" class="field" rows="6" maxlength="4000" placeholder="${esc(settings.values.panelDescription)}">${esc(v.description || '')}</textarea>
          <span class="hint">Discord formatting works: <code>**bold**</code>, <code>*italics*</code>, <code>__underline__</code>, new lines.</span></label>
        <div class="grid2">
          <label>Style <select name="mode" class="field"><option value="select" ${v.mode === 'select' ? 'selected' : ''}>Dropdown menu</option><option value="buttons" ${v.mode === 'buttons' ? 'selected' : ''}>Buttons</option></select></label>
          <label data-only-select>Dropdown placeholder <input name="placeholder" class="field" maxlength="150" value="${esc(v.placeholder || '')}" placeholder="Select a ticket type"></label>
          <label>Side colour <span class="color-pair"><input type="color" data-color-pick value="${esc(v.color || settings.values.embedColor)}" aria-label="Pick colour"><input name="color" class="field" maxlength="7" value="${esc(v.color || '')}" placeholder="${esc(settings.values.embedColor)} (default)"></span></label>
          <label>Footer <input name="footer" class="field" maxlength="2048" value="${esc(v.footer || '')}" placeholder="Optional"></label>
        </div>
        <label class="check"><input type="checkbox" name="show_list" ${v.show_list ? 'checked' : ''}> Also list the ticket types (with descriptions) in the text</label>
        <div>
          <p class="hint" style="margin-bottom:6px">Ticket types on this panel — shown in the order of the Ticket types tab. A type's description is shown under it in the dropdown.</p>
          <div class="role-list type-pick">
            ${settings.types.map((t) => `<label><input type="checkbox" name="type" value="${t.id}" ${chosen.has(t.id) ? 'checked' : ''}>
              ${emojiHtml(t.emoji)} ${esc(t.name)}${t.enabled ? '' : ' <span class="chip mono">disabled</span>'}</label>`).join('') || '<div class="hint" style="padding:6px">No ticket types yet — create them in the Ticket types tab first.</div>'}
          </div>
        </div>
      </div>
      <div class="panel-preview-wrap"><p class="hint">Preview</p><div class="dc-preview" data-panel-preview></div></div>
    </div>
    <div class="form-actions">
      <button class="btn solid" type="submit">${p ? 'Save & update in Discord' : 'Post panel'}</button>
      <button class="btn" type="button" data-panel-cancel>Cancel</button>
    </div>
  </form>`;
}

function panelBody(form) {
  const F = form.elements;
  return {
    title: F.title.value, description: F.description.value, mode: F.mode.value, placeholder: F.placeholder.value,
    color: F.color.value.trim() || null, footer: F.footer.value, show_list: F.show_list.checked,
    type_ids: [...form.querySelectorAll('input[name=type]:checked')].map((x) => Number(x.value)),
  };
}

// Rough Discord look so admins see what they'll get.
function panelPreview(b) {
  const list = settings.types.filter((t) => t.enabled && b.type_ids.includes(t.id));
  let text = b.description.trim() || settings.values.panelDescription;
  if (!list.length) text += '\n\n*Tickets are currently closed.*';
  else if (b.show_list) text += `\n\n${list.map((t) => `${t.emoji && !t.emoji.startsWith('<') ? `${t.emoji} ` : ''}**${t.name}**${t.description ? ` — ${t.description}` : ''}`).join('\n')}`;
  const color = /^#?[0-9a-f]{6}$/i.test(b.color || '') ? b.color.replace(/^#?/, '#') : settings.values.embedColor;
  const comp = !list.length ? '' : b.mode === 'select'
    ? `<div class="dc-select"><span>${esc(b.placeholder.trim() || 'Select a ticket type')}</span><span>⌄</span></div>
       <div class="dc-options">${list.map((t) => `<div class="dc-option"><span class="dc-emoji">${emojiHtml(t.emoji)}</span><div><b>${esc(t.name)}</b>${t.description ? `<small>${esc(t.description)}</small>` : ''}</div></div>`).join('')}</div>`
    : `<div class="dc-buttons">${list.map((t) => `<span class="preview-btn ${esc(t.style)}">${emojiHtml(t.emoji)} ${esc(t.name)}</span>`).join('')}</div>`;
  return `<div class="dc-embed" style="border-left-color:${esc(color)}">
      <div class="dc-title">${esc(b.title.trim() || settings.values.panelTitle)}</div>
      <div class="dc-desc">${md(text)}</div>
      ${b.footer.trim() ? `<div class="dc-footer">${esc(b.footer.trim())}</div>` : ''}
    </div>${comp}`;
}

function renderPanels() {
  $('#panels-count').textContent = settings.panels.length || '';
  const ed = settings.editingPanel;
  $('#panel-editor-slot').innerHTML = ed === 'new' ? panelEditorHtml(null) : '';
  $('#panels').innerHTML = settings.panels.map((p) => (ed === p.message_id ? `<li>${panelEditorHtml(p)}</li>` : panelRow(p))).join('')
    || '<li class="empty-row">No panels yet. Create one to start taking tickets.</li>';
  $('#new-panel').disabled = ed != null;
  renderTodo();
  const form = $('#panel-form');
  if (!form) return;
  const F = form.elements;
  const update = () => {
    $('[data-only-select]', form).hidden = F.mode.value !== 'select';
    $('[data-panel-preview]', form).innerHTML = panelPreview(panelBody(form));
  };
  form.addEventListener('input', update);
  form.addEventListener('change', update);
  $('[data-color-pick]', form).oninput = (e) => { F.color.value = e.target.value; update(); };
  update();
  form.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  form.onsubmit = async (e) => {
    e.preventDefault();
    const body = panelBody(form);
    const btn = form.querySelector('button[type=submit]');
    btn.disabled = true;
    try {
      if (ed === 'new') {
        const ch = pickValue('channel', F.channel_id.value, 'panel channel');
        if (ch.error || !ch.id) { toast(ch.error || 'Choose a channel'); btn.disabled = false; return; }
        await post('/api/admin/panels', { ...body, channel_id: ch.id });
      }
      else await api(`/api/admin/panels/${ed}`, { method: 'PUT', body: JSON.stringify(body) });
      settings.editingPanel = null;
      settings.panels = (await api('/api/admin/panels')).panels;
      renderPanels();
      toast(ed === 'new' ? 'Panel posted' : 'Panel updated in Discord', true);
    } catch (err) { toast(err.message); btn.disabled = false; }
  };
}

$('#new-panel').onclick = () => {
  if (!settings.types.length) { toast('Create a ticket type first (Ticket types tab)'); return; }
  settings.editingPanel = 'new';
  renderPanels();
};

$('[data-pane="panels"]').addEventListener('click', async (e) => {
  if (e.target.closest('[data-panel-cancel]')) { settings.editingPanel = null; renderPanels(); return; }
  const li = e.target.closest('li[data-panel-id]');
  if (!li) return;
  const id = li.dataset.panelId;
  if (e.target.closest('[data-panel-edit]')) { settings.editingPanel = id; renderPanels(); return; }
  if (e.target.closest('[data-panel-del]') && confirm('Delete this panel message from Discord?')) {
    try {
      await api(`/api/admin/panels/${id}`, { method: 'DELETE' });
      settings.panels = (await api('/api/admin/panels')).panels;
      renderPanels();
    } catch (err) { toast(err.message); }
  }
});

// Saved replies
function snippetEditor(s) {
  return `<form class="editor form sheet" id="snippet-form">
    <h3>${s ? `Edit “${esc(s.name)}”` : 'New saved reply'}</h3>
    <label>Name <input name="name" class="field" maxlength="60" required value="${esc(s?.name || '')}" placeholder="e.g. Greeting"></label>
    <label>Text <textarea name="content" class="field" rows="5" maxlength="2000" required placeholder="Hi {user}, thanks for reaching out…">${esc(s?.content || '')}</textarea></label>
    <p class="hint">Placeholders: <code>{user}</code> ticket opener, <code>{staff}</code> your name, <code>{ticket}</code> ticket number (filled in on the dashboard).</p>
    <div class="form-actions"><button class="btn solid" type="submit">${s ? 'Save changes' : 'Create'}</button><button class="btn" type="button" data-snip-cancel>Cancel</button></div>
  </form>`;
}
function renderSnippets() {
  $('#snip-count').textContent = settings.snippets.length || '';
  const ed = settings.editingSnippet;
  $('#snippet-editor-slot').innerHTML = ed === 'new' ? snippetEditor(null) : '';
  $('#snippets').innerHTML = settings.snippets.map((s) => (ed === s.id ? `<li>${snippetEditor(s)}</li>` : `<li data-sid="${s.id}">
      <div class="row-main"><div class="row-name">${esc(s.name)}</div><div class="row-desc clamp">${esc(s.content)}</div>
        <div class="file-no">Updated ${esc(fmtDate(s.updated_at))}${s.updated_by ? ` by ${esc(s.updated_by)}` : ''}</div></div>
      <div class="row-actions"><button class="btn" data-snip-edit>Edit</button><button class="btn danger" data-snip-del>Delete</button></div></li>`)).join('')
    || '<li class="empty-row">No saved replies yet.</li>';
  $('#new-snippet').disabled = ed !== null;
  const form = $('#snippet-form');
  if (!form) return;
  form.elements.name.focus();
  form.onsubmit = async (e) => {
    e.preventDefault();
    const body = { name: form.elements.name.value, content: form.elements.content.value };
    try {
      if (ed === 'new') await post('/api/snippets', body);
      else await api(`/api/snippets/${ed}`, { method: 'PUT', body: JSON.stringify(body) });
      settings.editingSnippet = null;
      settings.snippets = state.snippets = (await api('/api/snippets')).snippets;
      renderSnippets();
      toast('Saved', true);
    } catch (err) { toast(err.message); }
  };
}
$('#new-snippet').onclick = () => { settings.editingSnippet = 'new'; renderSnippets(); };
$('[data-pane="snippets"]').addEventListener('click', async (e) => {
  if (e.target.closest('[data-snip-cancel]')) { settings.editingSnippet = null; renderSnippets(); return; }
  const li = e.target.closest('li[data-sid]');
  if (!li) return;
  const id = Number(li.dataset.sid);
  if (e.target.closest('[data-snip-edit]')) { settings.editingSnippet = id; renderSnippets(); }
  if (e.target.closest('[data-snip-del]') && confirm('Delete this saved reply?')) {
    try {
      await api(`/api/snippets/${id}`, { method: 'DELETE' });
      settings.snippets = state.snippets = (await api('/api/snippets')).snippets;
      renderSnippets();
    } catch (err) { toast(err.message); }
  }
});

// Blacklist
function renderBlacklist() {
  $('#bl-count').textContent = settings.blacklist.length || '';
  $('#blacklist').innerHTML = settings.blacklist.map((b) => `<li data-uid="${esc(b.user_id)}">
      <div class="row-main"><div class="row-name">${esc(b.user_name || 'Unknown user')} <span class="file-no">${esc(b.user_id)}</span></div>
        <div class="row-desc">${esc(b.reason || 'No reason given')} · by ${esc(b.added_by || '—')} · ${esc(fmtDate(b.created_at))}</div></div>
      <div class="row-actions"><button class="btn" data-unblock>Unblock</button></div></li>`).join('')
    || '<li class="empty-row">Nobody is blocked.</li>';
}
$('#bl-form').onsubmit = async (e) => {
  e.preventDefault();
  const f = e.target;
  try {
    await post('/api/admin/blacklist', { user_id: f.elements.user_id.value.trim(), reason: f.elements.reason.value });
    settings.blacklist = (await api('/api/admin/blacklist')).entries;
    renderBlacklist();
    f.reset();
    toast('Blocked', true);
  } catch (err) { toast(err.message); }
};
$('#blacklist').onclick = async (e) => {
  const li = e.target.closest('li[data-uid]');
  if (!li || !e.target.closest('[data-unblock]')) return;
  try {
    await api(`/api/admin/blacklist/${li.dataset.uid}`, { method: 'DELETE' });
    settings.blacklist = (await api('/api/admin/blacklist')).entries;
    renderBlacklist();
  } catch (err) { toast(err.message); }
};

// ---------- Live updates ----------
function connectEvents() {
  const es = new EventSource('/api/events');
  const dot = $('#live');
  es.onopen = () => {
    dot.classList.add('on');
    dot.textContent = 'Live';
    // Catch up on anything missed while disconnected.
    if (connectEvents.seen) { loadList().catch(() => {}); if (state.current) openTicket(state.current.id); }
    connectEvents.seen = true;
  };
  es.onerror = () => { dot.classList.remove('on'); dot.textContent = 'Reconnecting'; };
  es.onmessage = (e) => {
    const ev = JSON.parse(e.data);
    if (ev.ticket) upsertTicket(ev.ticket, { flash: ev.type === 'ticket.created' });
    if (ev.type === 'ticket.created' && state.me.isStaff && ev.ticket.user_id !== state.me.id) {
      markUnread(ev.ticket.id);
      notify(`New ticket #${fileNo(ev.ticket.id)} · ${typeLabel(ev.ticket)}`, `${ev.ticket.user_name}: ${ev.ticket.subject}`, ev.ticket.id);
    }
    if (ev.type === 'message.created') {
      const m = ev.message;
      const tid = m.ticket_id;
      if (!ev.ticket) {
        const t = state.tickets.find((x) => x.id === tid);
        if (t) {
          t.message_count += 1;
          if (m.author_id && !m.is_note) t.last_activity = m.created_at;
          if (state.sort === 'activity') state.tickets.sort(compare);
          renderList();
        }
      }
      if (state.current?.id === tid) appendMessage(m);
      else if (m.author_id && m.author_id !== state.me.id) {
        markUnread(tid);
        const t = state.tickets.find((x) => x.id === tid);
        if (t && (t.claimed_by === state.me.id || t.user_id === state.me.id)) notify(`${m.author_name} · #${fileNo(tid)}`, m.content || 'Sent an attachment', tid);
      }
    }
    if (ev.type === 'message.updated' && state.current?.id === ev.message.ticket_id) replaceMessage(ev.message);
    if (state.me.isStaff && ev.type !== 'message.created' && ev.type !== 'message.updated') loadStats();
    if (state.view === 'empty') refreshHome();
  };
}

// Refresh relative times in the list every minute.
setInterval(() => { if (state.tickets.length) renderList(); }, 60_000);

boot();


// ---- System: health, backups, audit log ----
const fmtBytes = (n) => (n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(1)} MB`);
const fmtUptime = (sec) => {
  const d = Math.floor(sec / 86400); const h = Math.floor((sec % 86400) / 3600); const m = Math.floor((sec % 3600) / 60);
  return d ? `${d}d ${h}h` : h ? `${h}h ${m}m` : `${m}m`;
};
const AUDIT_LABEL = {
  'settings.update': 'changed settings', 'type.create': 'created ticket type', 'type.update': 'edited ticket type', 'type.move': 'reordered ticket type',
  'type.delete': 'deleted ticket type', 'panel.create': 'posted panel', 'panel.update': 'edited panel', 'panel.delete': 'deleted panel',
  'snippet.create': 'created saved reply', 'snippet.update': 'edited saved reply', 'snippet.delete': 'deleted saved reply',
  'blacklist.add': 'blocked', 'blacklist.remove': 'unblocked', 'backup.download': 'downloaded a database backup', 'roster.sync': 'synced the roster',
};
const TYPE_FIELD_LABEL = {
  name: 'Name', emoji: 'Emoji', description: 'Description', role_ids: 'Roles', user_ids: 'People', category_id: 'Category',
  roster_rule: 'Roster access', members: 'Members', error: 'Error', log_channel_id: 'Transcript channel', style: 'Button colour', enabled: 'Enabled', questions: 'Form questions', direction: 'Moved', reason: 'Reason', channel: 'Channel',
};
const auditVal = (v) => {
  if (v === null || v === undefined || v === '') return '—';
  if (Array.isArray(v)) return v.length ? (typeof v[0] === 'object' ? `${v.length} item${v.length === 1 ? '' : 's'}` : v.join(', ')) : 'none';
  if (typeof v === 'boolean') return v ? 'on' : 'off';
  if (typeof v === 'object') return 'minRank' in v ? ruleText(v) : JSON.stringify(v).slice(0, 60);
  const str = String(v);
  return str.length > 60 ? `${str.slice(0, 60)}…` : str;
};
function auditRow(e) {
  const changes = e.detail && !Array.isArray(e.detail) ? Object.entries(e.detail) : [];
  const label = (k) => (e.action === 'settings.update' ? settings.fields?.[k]?.label : TYPE_FIELD_LABEL[k]) || k;
  const lines = changes.map(([k, v]) => (Array.isArray(v) && v.length === 2
    ? `<div class="audit-change"><span>${esc(label(k))}:</span> ${esc(auditVal(v[0]))} → <b>${esc(auditVal(v[1]))}</b></div>`
    : `<div class="audit-change"><span>${esc(label(k))}:</span> ${esc(auditVal(v))}</div>`)).join('');
  return `<li><div class="row-main">
      <div><b>${esc(e.actor_name || 'System')}</b> ${esc(AUDIT_LABEL[e.action] || e.action)}${e.target && e.action !== 'settings.update' ? ` <b>${esc(e.target)}</b>` : ''}</div>
      ${lines}
    </div><time class="hint" title="${esc(new Date(e.at).toLocaleString())}">${esc(fmtDate(e.at))}</time></li>`;
}
let auditOldest = null;
async function loadAudit(more = false) {
  const r = await api(`/api/admin/audit${more && auditOldest ? `?before=${auditOldest}` : ''}`);
  const html = r.entries.map(auditRow).join('');
  if (more) $('#audit').insertAdjacentHTML('beforeend', html);
  else $('#audit').innerHTML = html || '<li class="empty-row">No changes recorded yet.</li>';
  if (r.entries.length) auditOldest = r.entries.at(-1).id;
  $('#audit-more').hidden = r.entries.length < 50;
}
async function renderSystem() {
  let s;
  try { s = await api('/api/admin/system'); } catch (e) { toast(e.message); return; }
  const d = s.discord || {};
  const tile = (label, value, sub = '', cls = '') => `<div class="sheet sys-tile ${cls}"><span class="hint">${label}</span><b>${value}</b>${sub ? `<span class="hint">${sub}</span>` : ''}</div>`;
  $('#sys-status').innerHTML = [
    tile('Discord', d.ready ? 'Connected' : 'Offline', d.ready ? `${esc(d.tag || '')}${d.ping >= 0 ? ` · ${d.ping} ms` : ''}` : esc(d.error || 'Connecting…'), d.ready ? 'ok' : 'bad'),
    tile('Server', esc(d.guild || '—'), d.members != null ? `${d.members} members` : ''),
    tile('Tickets', `${s.db.open} open`, `${s.db.tickets} total · ${s.db.messages} messages`),
    tile('Database', fmtBytes(s.db.size), 'SQLite (WAL)'),
    tile('Uptime', fmtUptime(s.uptime), `since ${esc(fmtDate(s.startedAt))}`),
    tile('Version', `v${esc(s.version)}`, `Node ${esc(s.node)}`),
    rosterTile(s.roster, tile),
  ].join('');
  const b = s.backups;
  $('#sys-backup-hint').innerHTML = b.keep
    ? `A snapshot is saved once a day to <code>${esc(b.dir)}</code>; the newest ${b.keep} are kept.${b.last.error ? ` <span class="chip warn">Last attempt failed: ${esc(b.last.error)}</span>` : ''} Downloads hold every transcript, so keep them private.`
    : 'Daily backups are off (<code>BACKUP_KEEP=0</code> in .env). You can still download one here.';
  $('#sys-backup-list').innerHTML = b.files.length
    ? b.files.map((f) => `<li><div class="row-main"><code>${esc(f.name)}</code></div><span class="hint">${fmtBytes(f.size)} · ${esc(fmtDate(f.at))}</span></li>`).join('')
    : `<li class="empty-row">${b.keep ? 'The first backup is written about a minute after the bot starts.' : 'No backups.'}</li>`;
  await loadAudit().catch((e) => toast(e.message));
}
$('#sys-refresh').onclick = () => renderSystem();

// ---------- Settings: Roster ----------
async function loadRoster() { settings.roster = await api('/api/admin/roster'); }
const sinceText = (ms) => (ms ? `${dur(Date.now() - ms)} ago` : '');
function rosterTile(r, tile) {
  if (!r?.configured) return tile('Roster', 'Not linked', 'Settings → Roster');
  const sy = r.sync || {};
  return sy.ok
    ? tile('Roster', `${r.members} members`, `synced ${esc(sinceText(sy.at))}`, 'ok')
    : tile('Roster', sy.at ? 'Sync failing' : 'Not synced', esc(sy.error || 'Waiting for the first sync'), 'bad');
}
function renderRoster() {
  const r = settings.roster;
  if (!r || !settings.values) return;
  const f = $('#roster-form');
  f.elements.rosterUrl.value = settings.values.rosterUrl || '';
  f.elements.rosterCard.checked = !!settings.values.rosterCard;
  f.elements.rosterStats.checked = !!settings.values.rosterStats;
  f.elements.hqDesk.checked = settings.values.hqDesk !== false;
  f.querySelector('[data-saved]').textContent = '';
  const tile = (label, value, sub = '', cls = '') => `<div class="sheet sys-tile ${cls}"><span class="hint">${label}</span><b>${value}</b>${sub ? `<span class="hint">${sub}</span>` : ''}</div>`;
  const sy = r.sync || {};
  const st = r.stats || {};
  $('#roster-status').innerHTML = [
    rosterTile(r, tile),
    r.configured ? tile('Last sync', sy.at ? esc(fmtDate(sy.at)) : '—', sy.site?.title ? esc(sy.site.title) : (sy.ms ? `${sy.ms} ms` : '')) : '',
    r.configured ? (st.off ? tile('Stats to roster', 'Off') : st.ok ? tile('Stats to roster', `${st.sent} staff`, `sent ${esc(sinceText(st.at))}${st.unmatched ? ` · ${st.unmatched} not on the roster` : ''}`, 'ok')
      : tile('Stats to roster', st.at ? 'Failing' : 'Not sent yet', esc(st.error || 'Sent every 15 minutes'), st.error ? 'bad' : '')) : '',
  ].join('');
  const steps = [];
  if (!r.secretSet) steps.push('Add <code>ROSTER_SECRET=</code> to <code>/srv/ticket-bot/.env</code> with a long random value (<code>openssl rand -hex 32</code>), then <code>sudo systemctl restart ticket-bot</code>.');
  else if (!r.secretOk) steps.push('<code>ROSTER_SECRET</code> in .env is too short: use at least 32 characters.');
  steps.push(`On the roster (Cloudflare → Pages → your roster → Settings → Variables and Secrets) add a <b>Secret</b> called <code>TICKETS_SECRET</code> with the same value, then redeploy the roster.`);
  if (!r.url) steps.push('Enter the roster address below and save.');
  $('#roster-setup').innerHTML = r.configured && sy.ok ? ''
    : `<div class="sheet todo"><b>${r.configured ? 'Not connected yet' : 'To connect the roster'}</b><ol>${steps.map((x) => `<li>${x}</li>`).join('')}</ol></div>`;
  $('#roster-sync').disabled = !r.configured;
  const o = r.options || {};
  $('#roster-dir').innerHTML = r.configured && r.members ? `<div class="sheet roster-dir"><h3>Synced from the roster</h3>
    <dl class="kv">
      <dt>Members with a linked Discord account</dt><dd>${r.members}</dd>
      <dt>Rosters</dt><dd>${esc((o.rosters || []).join(', ') || '—')}</dd>
      <dt>Departments</dt><dd>${esc((o.depts || []).join(', ') || '—')}</dd>
      <dt>Ranks</dt><dd>${esc((o.ranks || []).map((k) => k.name).join(', ') || '—')}</dd>
    </dl><p class="hint">Use these in <b>Ticket types → Roster access</b>. The bot copies the roster every 5 minutes and keeps the last copy if the roster is down.</p></div>` : '';
}
$('#roster-form').onsubmit = async (e) => {
  e.preventDefault();
  const F = e.target.elements;
  const btn = e.target.querySelector('button[type=submit]');
  btn.disabled = true;
  try {
    const out = await api('/api/admin/settings', { method: 'PUT', body: JSON.stringify({ rosterUrl: F.rosterUrl.value.trim().replace(/\/+$/, '') || null, rosterCard: F.rosterCard.checked, rosterStats: F.rosterStats.checked, hqDesk: F.hqDesk.checked }) });
    settings.values = out.values;
    await new Promise((ok) => setTimeout(ok, 1500)); // the bot syncs straight after a change
    await loadRoster();
    renderRoster();
    renderTypes();
    e.target.querySelector('[data-saved]').textContent = 'Saved';
    toast('Roster settings saved', true);
  } catch (err) { toast(err.message); }
  finally { btn.disabled = false; }
};
$('#roster-sync').onclick = async (e) => {
  const btn = e.currentTarget;
  btn.disabled = true;
  try {
    const out = await post('/api/admin/roster/sync', {});
    settings.roster = out;
    renderRoster();
    renderTypes();
    toast(out.result?.ok ? `Synced ${out.result.count} members` : `Sync failed: ${out.result?.error || 'unknown error'}`, !!out.result?.ok);
  } catch (err) { toast(err.message); }
  finally { btn.disabled = !settings.roster?.configured; }
};
$('#audit-more').onclick = () => loadAudit(true).catch((e) => toast(e.message));


// ---------- Account menu ----------
const acctPop = $('#acct-pop');
$('#acct-btn').onclick = (e) => {
  e.stopPropagation();
  acctPop.hidden = !acctPop.hidden;
  $('#acct-btn').setAttribute('aria-expanded', String(!acctPop.hidden));
};
document.addEventListener('click', (e) => {
  if (!acctPop.hidden && !e.target.closest('#acct-pop, #acct-btn')) { acctPop.hidden = true; $('#acct-btn').setAttribute('aria-expanded', 'false'); }
});
$('[data-open-keys]').onclick = () => { acctPop.hidden = true; $('#keys-dlg').showModal(); };
if (/Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent)) $$('kbd[data-mod]').forEach((k) => (k.textContent = '⌘ K'));

// ---------- Overview (home) ----------
const greeting = () => { const h = new Date().getHours(); return h < 5 ? 'Working late' : h < 12 ? 'Good morning' : h < 18 ? 'Good afternoon' : 'Good evening'; };
const refreshHome = debounce(() => { if (state.view === 'empty') renderHome(); }, 1500);

function homeRow(t) {
  const badges = [prioChip(t.priority), !t.first_response_at ? waitChip(t) : '', t.claimed_by_name ? `<span class="chip claimed">${t.claimed_by === state.me.id ? 'You' : esc(t.claimed_by_name)}</span>` : '<span class="chip">Unclaimed</span>'];
  return `<li><a href="#/t/${t.id}">${av(t.user_avatar, t.user_name)}
    <div class="hr-main"><div class="hr-subject">${esc(t.subject)}</div>
      <div class="hr-meta"><span class="file-no">#${fileNo(t.id)}</span> · ${esc(t.user_name)}${typeLabel(t) ? ` · ${esc(typeLabel(t))}` : ''}</div></div>
    <div class="chips hr-chips">${badges.filter(Boolean).join('')}</div></a></li>`;
}

async function renderHome() {
  const box = $('#home');
  if (!state.me) return;
  if (!state.me.isStaff) {
    const open = state.tickets.filter((t) => t.status === 'open').length;
    box.innerHTML = `<div class="home-user">
      <img class="seal-mark" src="/assets/img/seal.png" alt="" width="104" height="104">
      <p class="dateline">${esc(state.brand)}</p>
      <h1 class="page-title">Your tickets</h1>
      <p class="lead-note">${open ? `You have <b>${open}</b> open ticket${open === 1 ? '' : 's'}. Pick one from the list to read the conversation.` : 'You have no open tickets right now.'}
        To open a new one, use a ticket panel in the Discord server; it shows up here straight away, with the full conversation and transcript.</p>
    </div>`;
    return;
  }
  if (!box.dataset.loaded) box.innerHTML = '<div class="home-loading"><div class="skeleton"></div><div class="skeleton"></div><div class="skeleton"></div></div>';
  let d;
  try { d = await api('/api/overview'); } catch (e) { box.innerHTML = `<p class="a-empty">${esc(e.message)}</p>`; return; }
  box.dataset.loaded = '1';
  state.remindMs = d.remindAfterMinutes ? d.remindAfterMinutes * 60_000 : null;
  const k = d.kpi;
  const summary = [
    `<b>${k.open}</b> open`,
    k.unanswered ? `<b>${k.unanswered}</b> waiting for a first reply` : 'every open ticket has a reply',
    k.oldestWaiting ? `the oldest has waited <b>${dur(Date.now() - k.oldestWaiting)}</b>` : '',
  ].filter(Boolean).join(' · ');
  const tile = (label, value, sub = '', cls = '') => `<div class="${cls}"><dt>${label}</dt><dd>${value}</dd>${sub ? `<span class="hint">${sub}</span>` : ''}</div>`;
  const days = d.trend.map((v, i) => {
    const date = new Date(Date.now() - (13 - i) * 864e5);
    return { v, hi: i === 13, label: date.toLocaleDateString([], { day: 'numeric', month: 'short' }), tipText: `${date.toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' })}\n${v} opened` };
  });
  const maxLoad = Math.max(1, ...d.workload.map((w) => w.n));
  box.innerHTML = `
    <header class="home-head">
      <div>
        <p class="dateline">${esc(new Date().toLocaleDateString([], { weekday: 'long', day: 'numeric', month: 'long' }))} · ${esc(state.brand)}</p>
        <h1 class="page-title">${greeting()}, ${esc(state.me.name)}</h1>
        <p class="home-sum">${summary}</p>
      </div>
      <div class="home-actions">
        <a class="btn" href="#" data-home-filter="unclaimed">Unclaimed queue</a>
        <a class="btn solid" href="#" data-home-filter="mine">My tickets${k.mine ? ` <span class="pill">${k.mine}</span>` : ''}</a>
      </div>
    </header>
    <dl class="record home-kpi">
      ${tile('Open', k.open)}
      ${tile('Unanswered', k.unanswered, '', k.unanswered ? 'hot' : '')}
      ${tile('Unclaimed', k.unclaimed)}
      ${tile('Opened today', k.openedToday)}
      ${tile('Closed today', k.closedToday)}
      ${tile('First response', dur(k.frt7d), 'average, 7 days')}
      ${tile('Rating', k.rating7d ? `${Number(k.rating7d).toFixed(1)}<small>/ 5</small>` : '—', '7 days')}
    </dl>
    <div class="home-grid">
      <section class="home-sec span2">
        <div class="block-h"><h2>Needs attention</h2><span class="hint">Urgent and high first, then the longest without a reply</span></div>
        ${d.attention.length ? `<ul class="home-list">${d.attention.map(homeRow).join('')}</ul>` : '<p class="home-empty">Nothing needs attention. Every open ticket has a reply and nothing is urgent.</p>'}
      </section>
      <section class="home-sec">
        <div class="block-h"><h2>Opened</h2><span class="hint">last 14 days · ${d.trend.reduce((a, b) => a + b, 0)} total</span></div>
        ${pulse(days, { short: true })}
      </section>
      <section class="home-sec span2">
        <div class="block-h"><h2>My queue</h2><span class="hint">${k.mine} claimed by you</span></div>
        ${d.mine.length ? `<ul class="home-list">${d.mine.map(homeRow).join('')}</ul>` : '<p class="home-empty">You haven\'t claimed any open tickets. Pick one from <a href="#" data-home-filter="unclaimed">the unclaimed queue</a>.</p>'}
      </section>
      <section class="home-sec">
        <div class="block-h"><h2>Team workload</h2><span class="hint">open tickets claimed</span></div>
        ${d.workload.length ? `<ul class="load">${d.workload.map((w) => `<li><span class="load-name">${esc(w.name || w.id)}${w.id === state.me.id ? ' <span class="hint">(you)</span>' : ''}</span>
          <span class="load-bar"><i style="width:${Math.round((w.n / maxLoad) * 100)}%"></i></span><b class="tnum">${w.n}</b></li>`).join('')}</ul>` : '<p class="home-empty">No open tickets are claimed.</p>'}
      </section>
      <section class="home-sec span3">
        <div class="block-h"><h2>Recent activity</h2><span class="hint">latest messages in your tickets</span></div>
        ${d.activity.length ? `<ul class="feed">${d.activity.map((a) => `<li><a href="#/t/${a.ticket_id}">${av(a.author_avatar, a.author_name)}
          <div class="feed-main"><div><b>${esc(a.author_name)}</b>${a.is_staff ? ' <span class="m-tag">STAFF</span>' : ''} <span class="hint">in</span> <span class="file-no">#${fileNo(a.ticket_id)}</span> ${esc(a.subject)}</div>
          <div class="feed-text">${esc(a.content.replace(/\s+/g, ' '))}</div></div>
          <time class="m-time" title="${esc(new Date(a.created_at).toLocaleString())}">${ago(a.created_at)}</time></a></li>`).join('')}</ul>` : '<p class="home-empty">No messages yet.</p>'}
      </section>
    </div>`;
}
$('#home').addEventListener('click', (e) => {
  const f = e.target.closest('[data-home-filter]');
  if (!f) return;
  e.preventDefault();
  $(`#tabs button[data-status="${f.dataset.homeFilter}"]`)?.click();
  $('#list').scrollTop = 0;
});

// ---------- Command palette ----------
const cmdk = $('#cmdk');
const cmdQ = $('#cmdk-q');
let cmdItems = [];
let cmdSel = 0;
let cmdSeq = 0;

function paletteActions() {
  const go = (hash, tab) => () => {
    location.hash = hash;
    if (tab) setTimeout(() => $(`#s-tabs [data-tab="${tab}"]`)?.click(), 250);
  };
  const filter = (status) => () => { location.hash = '#/'; $(`#tabs button[data-status="${status}"]`)?.click(); };
  const a = [{ group: 'Go to', label: state.me?.isStaff ? 'Overview' : 'My tickets', hint: 'G H', run: go('#/') }];
  if (state.me?.isStaff) {
    a.push({ group: 'Go to', label: 'Analytics', hint: 'G A', run: go('#/analytics') });
    a.push({ group: 'Queue', label: 'Show unclaimed tickets', run: filter('unclaimed') });
    a.push({ group: 'Queue', label: 'Show tickets claimed by me', run: filter('mine') });
  }
  a.push({ group: 'Queue', label: 'Show open tickets', run: filter('open') });
  a.push({ group: 'Queue', label: 'Show closed tickets', run: filter('closed') });
  if (state.me?.isAdmin) {
    for (const [tab, label] of [['general', 'General settings'], ['types', 'Ticket types'], ['panels', 'Panels'], ['snippets', 'Saved replies'], ['blacklist', 'Blacklist'], ['system', 'System, backups and audit log']]) {
      a.push({ group: 'Settings', label, run: go('#/settings', tab) });
    }
  }
  if (state.me?.isStaff) a.push({ group: 'Actions', label: 'Export tickets as CSV (last 30 days)', run: () => { location.href = '/api/analytics/export.csv?days=30'; } });
  for (const t of ['light', 'dark', 'auto']) a.push({ group: 'Actions', label: `Theme: ${t[0].toUpperCase()}${t.slice(1)}`, run: () => applyTheme(t) });
  a.push({ group: 'Actions', label: 'Keyboard shortcuts', hint: '?', run: () => $('#keys-dlg').showModal() });
  a.push({ group: 'Actions', label: 'Sign out', run: () => $('#logout').click() });
  return a;
}

function renderPalette() {
  let last = '';
  $('#cmdk-list').innerHTML = cmdItems.length ? cmdItems.map((it, i) => {
    const head = it.group !== last ? `<li class="cmdk-group" role="presentation">${esc(it.group)}</li>` : '';
    last = it.group;
    return `${head}<li role="option" id="cmd-${i}" class="cmdk-item${i === cmdSel ? ' on' : ''}" data-i="${i}" aria-selected="${i === cmdSel}">
      ${it.avatar !== undefined ? av(it.avatar, it.name) : ''}<span class="cmdk-label">${it.html || esc(it.label)}</span>${it.hint ? `<kbd>${esc(it.hint)}</kbd>` : ''}</li>`;
  }).join('') : '<li class="cmdk-none">No matches</li>';
  cmdQ.setAttribute('aria-activedescendant', cmdItems.length ? `cmd-${cmdSel}` : '');
  $(`#cmd-${cmdSel}`)?.scrollIntoView({ block: 'nearest' });
}

async function updatePalette() {
  const seq = ++cmdSeq;
  const text = cmdQ.value.trim();
  const low = text.toLowerCase();
  const actions = paletteActions().filter((a) => !low || a.label.toLowerCase().includes(low) || a.group.toLowerCase().includes(low));
  const items = [];
  const num = /^#?(\d{1,7})$/.exec(text);
  if (num) items.push({ group: 'Tickets', label: `Open ticket #${fileNo(num[1])}`, run: () => { location.hash = `#/t/${Number(num[1])}`; } });
  cmdItems = [...items, ...actions];
  cmdSel = 0;
  renderPalette();
  if (text.length < 2) return;
  try {
    const { tickets } = await api(`/api/tickets?${new URLSearchParams({ status: 'all', q: text, limit: 6, sort: 'activity' })}`);
    if (seq !== cmdSeq) return;
    const found = tickets.filter((t) => !num || t.id !== Number(num[1])).map((t) => ({
      group: 'Tickets', avatar: t.user_avatar || '', name: t.user_name,
      html: `<span class="file-no">#${fileNo(t.id)}</span> ${esc(t.subject)} <span class="hint">· ${esc(t.user_name)}${t.status === 'closed' ? ' · closed' : ''}</span>`,
      label: t.subject, run: () => { location.hash = `#/t/${t.id}`; },
    }));
    cmdItems = [...items, ...found, ...actions];
    renderPalette();
  } catch { /* keep the actions */ }
}

function openPalette() {
  if (cmdk.open) return;
  cmdQ.value = '';
  cmdk.showModal();
  updatePalette();
  cmdQ.focus();
}
function runPalette(i) {
  const it = cmdItems[i];
  if (!it) return;
  cmdk.close();
  it.run();
}
$('#cmdk-open').onclick = openPalette;
cmdQ.addEventListener('input', debounce(updatePalette, 120));
cmdQ.addEventListener('keydown', (e) => {
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    if (!cmdItems.length) return;
    cmdSel = (cmdSel + (e.key === 'ArrowDown' ? 1 : -1) + cmdItems.length) % cmdItems.length;
    renderPalette();
  } else if (e.key === 'Enter') { e.preventDefault(); runPalette(cmdSel); }
});
$('#cmdk-list').addEventListener('click', (e) => { const li = e.target.closest('[data-i]'); if (li) runPalette(Number(li.dataset.i)); });
$('#cmdk-list').addEventListener('mousemove', (e) => {
  const li = e.target.closest('[data-i]');
  if (li && Number(li.dataset.i) !== cmdSel) { cmdSel = Number(li.dataset.i); $$('.cmdk-item', cmdk).forEach((x) => x.classList.toggle('on', x === li)); }
});
cmdk.addEventListener('click', (e) => { if (e.target === cmdk) cmdk.close(); }); // click on the backdrop
