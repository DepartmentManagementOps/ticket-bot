'use strict';

const $ = (s) => document.querySelector(s);
const state = {
  me: null,
  status: 'open',
  search: '',
  typeFilter: '',
  types: new Map(),     // id -> { id, name, emoji, enabled }
  canHandle: false,     // may the user act on the open ticket?
  tickets: [],          // current list, newest first
  hasMore: false,
  current: null,        // open ticket object
  messageIds: new Set(),
  lastMsg: null,        // for grouping consecutive messages
};

// ---------- Helpers ----------
async function api(url, opts = {}) {
  const res = await fetch(url, {
    ...opts,
    headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'fetch', ...(opts.headers || {}) },
  });
  if (res.status === 401) { showLogin(); throw new Error('Not logged in'); }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || res.statusText);
  return data;
}

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// Minimal, safe Discord-style markdown (input is escaped first).
function md(s) {
  return esc(s)
    .replace(/```(?:\w+\n)?([\s\S]*?)```/g, '<pre>$1</pre>')
    .replace(/`([^`\n]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>')
    .replace(/__([^_]+)__/g, '<u>$1</u>')
    .replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<i>$2</i>')
    .replace(/~~([^~]+)~~/g, '<s>$1</s>')
    .replace(/(https?:\/\/[^\s<]+)/g, '<a href="$1" target="_blank" rel="noopener noreferrer">$1</a>');
}

const defaultAvatar = 'https://cdn.discordapp.com/embed/avatars/0.png';
const fmtTime = (ts) => new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
const fmtDay = (ts) => new Date(ts).toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });
function ago(ts) {
  const s = (Date.now() - ts) / 1000;
  if (s < 60) return 'now';
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  if (s < 604800) return `${Math.floor(s / 86400)}d`;
  return new Date(ts).toLocaleDateString();
}

let toastTimer;
function toast(text, ok = false) {
  const t = $('#toast');
  t.textContent = text;
  t.className = `toast${ok ? ' ok' : ''}`;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), 3000);
}

function debounce(fn, ms) {
  let t;
  return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); };
}

// ---------- Auth ----------
function showLogin() {
  $('#app').hidden = true;
  $('#login').hidden = false;
}

async function boot() {
  try {
    state.me = await api('/api/me');
  } catch { return; }
  $('#login').hidden = true;
  $('#app').hidden = false;
  $('#me-avatar').src = state.me.avatar;
  $('#me-avatar').title = state.me.name;
  document.querySelectorAll('[data-staff]').forEach((el) => (el.hidden = !state.me.isStaff));
  $('#stats').hidden = !state.me.isStaff;
  $('#settings-link').hidden = !state.me.isAdmin;

  await loadTypes();
  await loadList();
  if (state.me.isStaff) loadStats();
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
  // Filter shows the types this user handles (all of them for head staff/admins).
  const mine = state.me.allTypes ? types : types.filter((t) => (state.me.typeIds || []).includes(t.id));
  const sel = $('#type-filter');
  sel.hidden = !state.me.isStaff || mine.length < 2;
  sel.innerHTML = '<option value="">All types</option>' + mine.map((t) => `<option value="${t.id}">${esc(t.emoji || '')} ${esc(t.name)}</option>`).join('');
  if (state.typeFilter && !mine.some((t) => String(t.id) === state.typeFilter)) state.typeFilter = '';
  sel.value = state.typeFilter;
}

const typeLabel = (t) => {
  const type = state.types.get(t.type_id);
  const name = type?.name || t.type_name;
  return name ? `${type?.emoji ? `${type.emoji} ` : ''}${name}` : '';
};

// ---------- Ticket list ----------
async function loadList(append = false) {
  const p = new URLSearchParams({ status: state.status, q: state.search, limit: 50 });
  if (state.typeFilter) p.set('type', state.typeFilter);
  if (append && state.tickets.length) p.set('before', state.tickets[state.tickets.length - 1].id);
  const { tickets, hasMore } = await api(`/api/tickets?${p}`);
  state.tickets = append ? state.tickets.concat(tickets) : tickets;
  state.hasMore = hasMore;
  renderList();
}

function matchesFilter(t) {
  if (state.typeFilter && String(t.type_id) !== state.typeFilter) return false;
  switch (state.status) {
    case 'open': return t.status === 'open';
    case 'closed': return t.status === 'closed';
    case 'unclaimed': return t.status === 'open' && !t.claimed_by;
    case 'mine': return t.status === 'open' && t.claimed_by === state.me.id;
    default: return true;
  }
}

function ticketItem(t) {
  const badges = [`<span class="badge ${t.status}">${t.status}</span>`];
  const tl = typeLabel(t);
  if (tl) badges.push(`<span class="badge type">${esc(tl)}</span>`);
  if (t.status === 'open' && t.claimed_by_name) badges.push(`<span class="badge claimed">${esc(t.claimed_by_name)}</span>`);
  return `<li data-id="${t.id}" class="${state.current?.id === t.id ? 'active' : ''}">
    <img src="${esc(t.user_avatar || defaultAvatar)}" alt="" loading="lazy">
    <div class="li-body">
      <div class="li-top"><span>#${t.id} · ${esc(t.user_name)}</span><span>${ago(t.last_activity || t.created_at)}</span></div>
      <div class="li-subject">${esc(t.subject)}</div>
      <div class="li-bottom">${badges.join('')}<span>💬 ${t.message_count}</span></div>
    </div>
  </li>`;
}

function renderList() {
  const list = $('#list');
  list.innerHTML = state.tickets.length
    ? state.tickets.map(ticketItem).join('')
    : '<li class="list-empty">No tickets here 🎉</li>';
  $('#more').hidden = !state.hasMore;
}

function upsertTicket(t, { flash = false } = {}) {
  const idx = state.tickets.findIndex((x) => x.id === t.id);
  const fits = matchesFilter(t) && !state.search;
  if (idx >= 0) {
    if (matchesFilter(t)) state.tickets[idx] = t;
    else state.tickets.splice(idx, 1);
  } else if (fits) {
    state.tickets.unshift(t);
    state.tickets.sort((a, b) => b.id - a.id);
  }
  renderList();
  if (flash) $(`#list li[data-id="${t.id}"]`)?.classList.add('flash');
  if (state.current?.id === t.id) { state.current = t; renderHeader(); }
}

$('#list').onclick = (e) => {
  const li = e.target.closest('li[data-id]');
  if (li) location.hash = `#/t/${li.dataset.id}`;
};
$('#more').onclick = () => loadList(true).catch((e) => toast(e.message));

$('#tabs').onclick = (e) => {
  const b = e.target.closest('button[data-status]');
  if (!b) return;
  document.querySelectorAll('#tabs button').forEach((x) => x.classList.toggle('active', x === b));
  state.status = b.dataset.status;
  loadList().catch((e) => toast(e.message));
};

$('#type-filter').onchange = (e) => {
  state.typeFilter = e.target.value;
  loadList().catch((err) => toast(err.message));
};

$('#search').oninput = debounce((e) => {
  state.search = e.target.value.trim();
  loadList().catch((err) => toast(err.message));
}, 250);

const loadStats = debounce(async () => {
  try {
    const s = await api('/api/stats');
    $('#s-open').textContent = s.open;
    $('#s-unclaimed').textContent = s.unclaimed;
    $('#s-closed').textContent = s.closed24h;
    $('#s-total').textContent = s.total;
  } catch { /* ignore */ }
}, 300);

// ---------- Ticket view ----------
function route() {
  const m = location.hash.match(/^#\/t\/(\d+)/);
  $('#settings').hidden = true;
  if (m) openTicket(Number(m[1]));
  else if (location.hash === '#/settings' && state.me?.isAdmin) openSettings();
  else closeView();
}
window.addEventListener('hashchange', route);

function closeView() {
  state.current = null;
  $('#ticket').hidden = true;
  $('#settings').hidden = true;
  $('#empty').hidden = false;
  $('#app').classList.remove('viewing');
  document.querySelectorAll('#list li.active').forEach((li) => li.classList.remove('active'));
}

async function openTicket(id) {
  let data;
  try {
    data = await api(`/api/tickets/${id}`);
  } catch (e) {
    toast(e.message);
    return;
  }
  state.current = data.ticket;
  state.canHandle = data.canHandle;
  state.messageIds = new Set();
  state.lastMsg = null;

  $('#empty').hidden = true;
  $('#settings').hidden = true;
  $('#ticket').hidden = false;
  $('#app').classList.add('viewing');
  document.querySelectorAll('#list li').forEach((li) => li.classList.toggle('active', Number(li.dataset.id) === id));

  renderHeader();
  const box = $('#messages');
  box.innerHTML = data.messages.map(messageHtml).join('');
  box.scrollTop = box.scrollHeight;
  if (state.canHandle && data.ticket.status === 'open' && matchMedia('(min-width: 801px)').matches) $('#input').focus();
}

function renderHeader() {
  const t = state.current;
  $('#t-subject').textContent = `#${t.id} · ${t.subject}`;
  const tl = typeLabel(t);
  const meta = [
    `<span class="badge ${t.status}">${t.status}</span>`,
    tl ? `<span class="badge type">${esc(tl)}</span>` : '',
    `<span>by ${esc(t.user_name)}</span>`,
    `<span>opened ${new Date(t.created_at).toLocaleString()}</span>`,
  ];
  if (t.claimed_by_name) meta.push(`<span class="badge claimed">claimed: ${esc(t.claimed_by_name)}</span>`);
  $('#t-meta').innerHTML = meta.filter(Boolean).join('');

  const open = t.status === 'open';
  const staff = state.canHandle;
  $('#claim').hidden = !staff || !open || !!t.claimed_by;
  $('#close').hidden = !staff || !open;
  $('#composer').hidden = !staff || !open;
  const note = $('#closed-note');
  note.hidden = open && staff;
  note.textContent = open
    ? 'Reply in the Discord channel — only staff for this ticket type can reply here.'
    : `Closed ${t.closed_at ? new Date(t.closed_at).toLocaleString() : ''} by ${t.closed_by || 'unknown'}${t.close_reason ? ` — ${t.close_reason}` : ''}`;
}

function messageHtml(m) {
  state.messageIds.add(m.id);
  let html = '';
  const prev = state.lastMsg;
  if (!prev || new Date(prev.created_at).toDateString() !== new Date(m.created_at).toDateString()) {
    html += `<div class="day">${fmtDay(m.created_at)}</div>`;
  }
  if (!m.author_id) {
    state.lastMsg = m;
    return `${html}<div class="sys">${esc(m.content)} · ${fmtTime(m.created_at)}</div>`;
  }
  const cont = prev && prev.author_id === m.author_id && m.created_at - prev.created_at < 5 * 60_000 && !html;
  state.lastMsg = m;

  const atts = (m.attachments || [])
    .filter((a) => /^https:\/\//.test(a.url))
    .map((a) => (a.type || '').startsWith('image/')
      ? `<a href="${esc(a.url)}" target="_blank" rel="noopener noreferrer"><img src="${esc(a.url)}" alt="${esc(a.name)}" loading="lazy"></a>`
      : `<a class="file" href="${esc(a.url)}" target="_blank" rel="noopener noreferrer">📎 ${esc(a.name)}</a>`)
    .join('');

  return `${html}<div class="msg${cont ? ' cont' : ''}">
    <img class="avatar" src="${esc(m.author_avatar || defaultAvatar)}" alt="" loading="lazy">
    <div class="m-body">
      ${cont ? '' : `<div class="m-head"><span class="m-name${m.is_staff ? ' staff' : ''}">${esc(m.author_name)}</span>${m.is_staff ? '<span class="m-tag">STAFF</span>' : ''}<span class="m-time">${fmtTime(m.created_at)}${m.via_web ? ' · via web' : ''}</span></div>`}
      ${m.content ? `<div class="m-text">${md(m.content)}</div>` : ''}
      ${atts ? `<div class="m-att">${atts}</div>` : ''}
    </div>
  </div>`;
}

function appendMessage(m) {
  if (state.messageIds.has(m.id)) return;
  const box = $('#messages');
  const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 120;
  box.insertAdjacentHTML('beforeend', messageHtml(m));
  if (nearBottom || m.author_id === state.me.id) box.scrollTop = box.scrollHeight;
}

$('#back').onclick = () => { location.hash = ''; };

$('#claim').onclick = async () => {
  try { await api(`/api/tickets/${state.current.id}/claim`, { method: 'POST' }); }
  catch (e) { toast(e.message); }
};

$('#close').onclick = async () => {
  const reason = prompt('Close reason (optional):');
  if (reason === null) return;
  try {
    await api(`/api/tickets/${state.current.id}/close`, { method: 'POST', body: JSON.stringify({ reason }) });
    toast('Ticket closed', true);
  } catch (e) { toast(e.message); }
};

// Composer
const input = $('#input');
const autosize = () => { input.style.height = 'auto'; input.style.height = `${Math.min(input.scrollHeight, 200)}px`; };
input.addEventListener('input', autosize);
input.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); $('#composer').requestSubmit(); }
});
$('#composer').onsubmit = async (e) => {
  e.preventDefault();
  const content = input.value.trim();
  if (!content || !state.current) return;
  const btn = e.target.querySelector('button');
  btn.disabled = true;
  try {
    const { message } = await api(`/api/tickets/${state.current.id}/messages`, { method: 'POST', body: JSON.stringify({ content }) });
    input.value = '';
    autosize();
    appendMessage(message);
  } catch (err) {
    toast(err.message);
  } finally {
    btn.disabled = false;
    input.focus();
  }
};

// ---------- Settings: ticket types & panels (Manage Server only) ----------
const settings = { meta: null, types: [], panels: [], editing: null };
const STYLE_NAMES = { Primary: 'Blurple', Secondary: 'Grey', Success: 'Green', Danger: 'Red' };

function emojiHtml(e) {
  const m = /^<(a?):\w+:(\d+)>$/.exec(e || '');
  if (m) return `<img src="https://cdn.discordapp.com/emojis/${m[2]}.${m[1] ? 'gif' : 'png'}?size=32" alt="" style="width:1.2em;height:1.2em;vertical-align:middle">`;
  return esc(e || '');
}
const roleById = (id) => settings.meta.roles.find((r) => r.id === id);
const roleColor = (r) => (r && r.color !== '#000000' ? r.color : '#99aab5');

async function openSettings() {
  state.current = null;
  $('#empty').hidden = true;
  $('#ticket').hidden = true;
  $('#settings').hidden = false;
  $('#app').classList.add('viewing');
  document.querySelectorAll('#list li.active').forEach((li) => li.classList.remove('active'));
  try {
    const [meta, t, p] = await Promise.all([api('/api/admin/meta'), api('/api/admin/types'), api('/api/admin/panels')]);
    Object.assign(settings, { meta, types: t.types, panels: p.panels, editing: null });
  } catch (e) { toast(e.message); return; }
  renderTypes();
  renderPanels();
}

async function reloadTypes() {
  settings.types = (await api('/api/admin/types')).types;
  await loadTypes();
  renderTypes();
}

function rolesChips(t) {
  const staff = roleById(settings.meta.staffRoleId);
  const chips = t.role_ids.filter((id) => id !== settings.meta.staffRoleId).map((id) => {
    const r = roleById(id);
    return r
      ? `<span class="chip"><span class="dot" style="background:${esc(roleColor(r))}"></span>${esc(r.name)}</span>`
      : '<span class="chip warn">deleted role</span>';
  });
  chips.push(`<span class="chip" title="Head staff role always has access">★ ${esc(staff?.name || 'Head staff')}</span>`);
  return chips.join('');
}

function catChip(t) {
  if (!t.category_id) return '<span class="chip">📁 Default category</span>';
  const c = settings.meta.categories.find((x) => x.id === t.category_id);
  return c ? `<span class="chip">📁 ${esc(c.name)}</span>` : '<span class="chip warn">📁 deleted category</span>';
}

function typeRow(t, idx) {
  return `<li class="${t.enabled ? '' : 'off'}" data-id="${t.id}">
    <div class="type-emoji">${emojiHtml(t.emoji) || '🎫'}</div>
    <div class="type-main">
      <div class="type-name">${esc(t.name)}
        ${t.enabled ? '' : '<span class="badge">disabled</span>'}
        ${t.open_count ? `<span class="badge open">${t.open_count} open</span>` : ''}</div>
      ${t.description ? `<div class="type-desc">${esc(t.description)}</div>` : ''}
      <div class="chips">${rolesChips(t)}${catChip(t)}</div>
    </div>
    <div class="row-actions">
      <button class="btn" data-act="up" ${idx === 0 ? 'disabled' : ''} title="Move up">↑</button>
      <button class="btn" data-act="down" ${idx === settings.types.length - 1 ? 'disabled' : ''} title="Move down">↓</button>
      <button class="btn" data-act="edit">Edit</button>
      <button class="btn btn-danger" data-act="delete">Delete</button>
    </div>
  </li>`;
}

function editorHtml(t) {
  const { roles, categories, staffRoleId } = settings.meta;
  const v = t || { name: '', emoji: '', description: '', role_ids: [], category_id: '', style: 'Primary', enabled: true };
  const staff = roleById(staffRoleId);
  return `<form class="editor form" id="type-form">
    <div class="grid2">
      <label>Name <input name="name" maxlength="80" required value="${esc(v.name)}" placeholder="e.g. Billing"></label>
      <label>Emoji <input name="emoji" maxlength="64" value="${esc(v.emoji || '')}" placeholder="💳 or <:name:id>"></label>
    </div>
    <label>Short description (shown on the panel)
      <input name="description" maxlength="100" value="${esc(v.description || '')}" placeholder="Payments, refunds and invoices"></label>
    <div class="grid2">
      <label>Category for new ticket channels
        <select name="category_id"><option value="">Default (from .env)</option>
          ${categories.map((c) => `<option value="${c.id}" ${c.id === v.category_id ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}
        </select></label>
      <label>Button colour
        <select name="style">${Object.entries(STYLE_NAMES).map(([k, n]) => `<option value="${k}" ${k === v.style ? 'selected' : ''}>${n}</option>`).join('')}</select></label>
    </div>
    <div>
      <div class="muted" style="margin:0 0 5px">Roles that handle this type — they're pinged on new tickets and can see, reply, claim and close them.
        <b>${esc(staff?.name || 'Head staff')}</b> always has access too.</div>
      <div class="role-picker">
        <input type="search" placeholder="Filter roles…" data-role-filter>
        <div class="role-list">
          ${roles.filter((r) => r.id !== staffRoleId).map((r) => `<label data-name="${esc(r.name.toLowerCase())}">
            <input type="checkbox" name="role" value="${r.id}" ${v.role_ids.includes(r.id) ? 'checked' : ''}>
            <span class="dot" style="background:${esc(roleColor(r))}"></span>${esc(r.name)}</label>`).join('') || '<div class="muted" style="padding:6px">No roles found.</div>'}
        </div>
      </div>
    </div>
    <label class="check"><input type="checkbox" name="enabled" ${v.enabled ? 'checked' : ''}> Enabled (shown on the panel)</label>
    <div class="muted" style="margin:0">Preview: <span class="preview-btn" data-preview></span></div>
    <div style="display:flex;gap:8px">
      <button class="btn btn-primary" type="submit">${t ? 'Save changes' : 'Create type'}</button>
      <button class="btn" type="button" data-act="cancel">Cancel</button>
    </div>
  </form>`;
}

function renderTypes() {
  $('#type-editor-slot').innerHTML = settings.editing === 'new' ? editorHtml(null) : '';
  $('#types').innerHTML = settings.types.length
    ? settings.types.map((t, idx) => (settings.editing === t.id ? `<li>${editorHtml(t)}</li>` : typeRow(t, idx))).join('')
    : '<li class="muted">No ticket types yet — create one to get started.</li>';
  $('#new-type').disabled = settings.editing !== null || settings.types.length >= 25;
  if (settings.editing !== null) bindEditor();
}

function bindEditor() {
  const form = $('#type-form');
  const F = form.elements;
  const preview = form.querySelector('[data-preview]');
  const updatePreview = () => {
    preview.className = `preview-btn ${F.style.value}`;
    preview.innerHTML = `${emojiHtml(F.emoji.value.trim())} ${esc(F.name.value.trim() || 'Name')}`;
  };
  form.addEventListener('input', updatePreview);
  updatePreview();
  form.querySelector('[data-role-filter]').oninput = (e) => {
    const f = e.target.value.toLowerCase();
    form.querySelectorAll('.role-list label').forEach((l) => (l.hidden = !l.dataset.name.includes(f)));
  };
  F.name.focus();
  form.onsubmit = async (e) => {
    e.preventDefault();
    const body = {
      name: F.name.value, emoji: F.emoji.value, description: F.description.value,
      category_id: F.category_id.value || null, style: F.style.value, enabled: F.enabled.checked,
      role_ids: [...form.querySelectorAll('input[name=role]:checked')].map((x) => x.value),
    };
    const editingId = settings.editing;
    try {
      if (editingId === 'new') await api('/api/admin/types', { method: 'POST', body: JSON.stringify(body) });
      else await api(`/api/admin/types/${editingId}`, { method: 'PUT', body: JSON.stringify(body) });
      settings.editing = null;
      await reloadTypes();
      renderList();
      toast(editingId === 'new' ? 'Ticket type created' : 'Saved', true);
    } catch (err) { toast(err.message); }
  };
}

$('#new-type').onclick = () => { settings.editing = 'new'; renderTypes(); };
$('#settings-back').onclick = () => { location.hash = ''; };

$('#settings').addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-act]');
  if (!btn) return;
  const act = btn.dataset.act;
  if (act === 'cancel') { settings.editing = null; renderTypes(); return; }
  const id = Number(btn.closest('li[data-id]')?.dataset.id);
  const type = settings.types.find((t) => t.id === id);
  if (!type) return;
  try {
    if (act === 'edit') { settings.editing = id; renderTypes(); return; }
    if (act === 'up' || act === 'down') {
      await api(`/api/admin/types/${id}/move`, { method: 'POST', body: JSON.stringify({ dir: act }) });
    }
    if (act === 'delete') {
      const msg = `Delete "${type.name}"?` + (type.open_count ? `\n\n${type.open_count} open ticket(s) will stay open, but only head staff will be able to handle them.` : '');
      if (!confirm(msg)) return;
      await api(`/api/admin/types/${id}`, { method: 'DELETE' });
      toast('Ticket type deleted', true);
    }
    await reloadTypes();
  } catch (err) { toast(err.message); }
});

function renderPanels() {
  const { channels } = settings.meta;
  $('#panels').innerHTML = settings.panels.map((p) => `<li>
      <div class="type-main"><div class="type-name">#${esc(p.channel_name)}</div><div class="type-desc">${esc(p.title || 'Need help?')}</div></div>
      <div class="row-actions">
        <button class="btn btn-danger" data-panel="${esc(p.message_id)}">Delete</button>
      </div></li>`).join('') || '<li class="muted">No panels posted yet.</li>';
  const sel = $('#panel-form').elements.channel_id;
  sel.innerHTML = '<option value="">Choose a channel…</option>' + channels.map((c) => `<option value="${c.id}">#${esc(c.name)}</option>`).join('');
}

$('#panels').onclick = async (e) => {
  const b = e.target.closest('[data-panel]');
  if (!b || !confirm('Delete this panel message from Discord?')) return;
  try {
    await api(`/api/admin/panels/${b.dataset.panel}`, { method: 'DELETE' });
    settings.panels = (await api('/api/admin/panels')).panels;
    renderPanels();
  } catch (err) { toast(err.message); }
};

$('#panel-form').onsubmit = async (e) => {
  e.preventDefault();
  const f = e.target;
  const btn = f.querySelector('button');
  btn.disabled = true;
  try {
    await api('/api/admin/panels', { method: 'POST', body: JSON.stringify({ channel_id: f.elements.channel_id.value, title: f.elements.title.value, description: f.elements.description.value }) });
    settings.panels = (await api('/api/admin/panels')).panels;
    renderPanels();
    f.reset();
    toast('Panel posted', true);
  } catch (err) { toast(err.message); }
  finally { btn.disabled = false; }
};

// ---------- Live updates ----------
function connectEvents() {
  const es = new EventSource('/api/events');
  const dot = $('#live');
  es.onopen = () => {
    dot.classList.add('on');
    // Catch up on anything missed while disconnected.
    if (connectEvents.seen) { loadList().catch(() => {}); if (state.current) openTicket(state.current.id); }
    connectEvents.seen = true;
  };
  es.onerror = () => dot.classList.remove('on');
  es.onmessage = (e) => {
    const ev = JSON.parse(e.data);
    if (ev.ticket) upsertTicket(ev.ticket, { flash: ev.type === 'ticket.created' });
    if (ev.type === 'message.created') {
      const tid = ev.message.ticket_id;
      if (!ev.ticket) {
        const t = state.tickets.find((x) => x.id === tid);
        if (t) { t.message_count += 1; t.last_activity = ev.message.created_at; renderList(); }
      }
      if (state.current?.id === tid) appendMessage(ev.message);
    }
    if (state.me.isStaff && ev.type !== 'message.created') loadStats();
  };
}

// Refresh relative times in the list every minute.
setInterval(() => { if (state.tickets.length) renderList(); }, 60_000);

boot();
