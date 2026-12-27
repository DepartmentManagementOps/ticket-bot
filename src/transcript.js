// A self-contained HTML transcript of one ticket: no scripts, no external CSS, opens offline.
// Attached to the log channel on close so the record survives even if the dashboard is down.

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function md(s) {
  return esc(s)
    .replace(/```(?:\w+\n)?([\s\S]*?)```/g, '<pre>$1</pre>')
    .replace(/`([^`\n]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>')
    .replace(/__([^_]+)__/g, '<u>$1</u>')
    .replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<i>$2</i>')
    .replace(/~~([^~]+)~~/g, '<s>$1</s>')
    .replace(/(https?:\/\/[^\s<]+)/g, '<a href="$1">$1</a>');
}

const fmt = (ts) => (ts ? new Date(ts).toISOString().replace('T', ' ').slice(0, 16) + ' UTC' : '—');
const dur = (ms) => {
  if (ms == null) return '—';
  const m = Math.round(ms / 60000);
  if (m < 60) return `${m} min`;
  const h = m / 60;
  return h < 48 ? `${h.toFixed(1)} h` : `${(h / 24).toFixed(1)} days`;
};

const CSS = `
:root{color-scheme:light dark;--paper:#f3f1ea;--sheet:#fbfaf6;--ink:#1f211c;--ink2:#4b4e45;--muted:#6a6d62;--rule:#1f211c29;--ruleink:#1f211c;--sage:#85a16b;--sageink:#4f6a39;--warn:#7a5a12;--warnwash:#f5ecd2}
@media (prefers-color-scheme:dark){:root{--paper:#0d0d0c;--sheet:#141413;--ink:#ecebe5;--ink2:#c3c1b8;--muted:#9a988e;--rule:#ffffff1a;--ruleink:#9a988e;--sageink:#a6c08f;--warn:#e9cf7f;--warnwash:#e9cf7f14}}
*{box-sizing:border-box}body{margin:0;background:var(--paper);color:var(--ink);font:15px/1.5 "Helvetica Neue",Helvetica,Arial,sans-serif}
.wrap{max-width:880px;margin:0 auto;padding:32px 20px 64px}
.kick{font:12px ui-monospace,Menlo,Consolas,monospace;color:var(--muted);letter-spacing:.04em}
h1{font:700 30px/1.1 "Century Schoolbook",Georgia,serif;margin:6px 0 0}
.head{border-bottom:3px double var(--ruleink);padding-bottom:18px}
dl{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));margin:0;border-bottom:1px solid var(--rule)}
dl div{padding:12px 14px 12px 0}dl div+div{padding-left:14px;border-left:1px solid var(--rule)}
dt{font-size:12px;color:var(--muted)}dd{margin:2px 0 0;font-weight:700}
.m{display:grid;grid-template-columns:150px 1fr;gap:12px;padding:10px 0;border-bottom:1px solid var(--rule)}
.who{font-weight:700;overflow-wrap:anywhere}.who small{display:block;font:11px ui-monospace,Menlo,monospace;color:var(--muted);font-weight:400}
.staff .who{color:var(--sageink)}.txt{white-space:pre-wrap;overflow-wrap:anywhere}
.sys{padding:8px 0;border-bottom:1px solid var(--rule);color:var(--muted);font-size:13px;text-align:center}
.note{background:var(--warnwash);border-left:4px solid var(--warn);padding-left:10px}.note .tag{font:11px ui-monospace,monospace;color:var(--warn);letter-spacing:.08em}
.del .txt{text-decoration:line-through;color:var(--muted)}
pre,code{font-family:ui-monospace,Menlo,monospace;background:var(--sheet);border:1px solid var(--rule)}pre{padding:8px;overflow-x:auto}code{padding:0 3px}
a{color:var(--sageink)}img{max-width:320px;display:block;margin-top:6px;border:1px solid var(--rule)}
h2{font:700 18px "Century Schoolbook",Georgia,serif;border-top:2px solid var(--ruleink);padding-top:8px;margin:28px 0 4px}
@media(max-width:600px){.m{grid-template-columns:1fr;gap:2px}}`;

// includeNotes: true for staff copies (log channel / staff download), false for the ticket opener.
function renderTranscript(ticket, messages, { includeNotes = false, brand = 'Tickets' } = {}) {
  const rows = messages
    .filter((m) => includeNotes || !m.is_note)
    .map((m) => {
      if (!m.author_id) return `<div class="sys">${esc(m.content)} · ${fmt(m.created_at)}</div>`;
      const atts = (typeof m.attachments === 'string' ? JSON.parse(m.attachments || '[]') : m.attachments || [])
        .map((a) => ((a.type || '').startsWith('image/') ? `<a href="${esc(a.url)}"><img src="${esc(a.url)}" alt="${esc(a.name)}"></a>` : `<a href="${esc(a.url)}">📎 ${esc(a.name)}</a>`))
        .join('');
      const cls = ['m', m.is_staff ? 'staff' : '', m.is_note ? 'note' : '', m.deleted ? 'del' : ''].filter(Boolean).join(' ');
      return `<div class="${cls}"><div class="who">${esc(m.author_name)}<small>${fmt(m.created_at)}${m.via_web ? ' · web' : ''}${m.edited_at ? ' · edited' : ''}${m.deleted ? ' · deleted' : ''}</small></div>
<div>${m.is_note ? '<div class="tag">INTERNAL NOTE</div>' : ''}<div class="txt">${md(m.content)}</div>${atts}</div></div>`;
    })
    .join('\n');

  const fields = [
    ['Type', ticket.type_name || '—'], ['Opened by', ticket.user_name], ['Priority', ticket.priority || 'normal'],
    ['Claimed by', ticket.claimed_by_name || '—'], ['Opened', fmt(ticket.created_at)], ['Closed', fmt(ticket.closed_at)],
    ['First response', dur(ticket.first_response_at && ticket.first_response_at - ticket.created_at)],
    ['Closed by', ticket.closed_by || '—'], ['Rating', ticket.rating ? `${'★'.repeat(ticket.rating)}${'☆'.repeat(5 - ticket.rating)}` : '—'],
    ...(includeNotes && ticket.rating_comment ? [['Rating comment', ticket.rating_comment]] : []),   // [DMO change] staff copies only (src/ratingcomment.js)
  ];

  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Ticket #${ticket.id} · ${esc(ticket.subject)}</title><style>${CSS}</style></head><body><div class="wrap">
<div class="head"><div class="kick">${esc(brand)} · FILE № ${String(ticket.id).padStart(4, '0')}</div><h1>${esc(ticket.subject)}</h1></div>
<dl>${fields.map(([k, v]) => `<div><dt>${k}</dt><dd>${esc(v)}</dd></div>`).join('')}</dl>
${ticket.close_reason ? `<p><b>Close reason:</b> ${esc(ticket.close_reason)}</p>` : ''}
<h2>Transcript</h2>
${rows || '<p>No messages.</p>'}
<p class="kick" style="margin-top:24px">Generated ${fmt(Date.now())}</p>
</div></body></html>`;
}

module.exports = { renderTranscript };
