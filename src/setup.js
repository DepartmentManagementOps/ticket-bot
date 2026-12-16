// /setup: one command that opens a private control panel (Manage Server only). Every screen is a message with
// buttons, pickers and short forms; it changes the same settings as the dashboard (src/settings.js, src/types.js,
// src/panels.js), so the two always agree. Custom IDs all start with "setup:".
const {
  SlashCommandBuilder, PermissionFlagsBits: P, ChannelType, MessageFlags, EmbedBuilder,
  ModalBuilder, ActionRowBuilder, TextInputBuilder, TextInputStyle, ButtonBuilder, ButtonStyle,
  StringSelectMenuBuilder, RoleSelectMenuBuilder, ChannelSelectMenuBuilder, UserSelectMenuBuilder,
} = require('discord.js');
const cfg = require('./config');
const settings = require('./settings');
const types = require('./types');
const panels = require('./panels');
const { getTypes, getType, q } = require('./db');

const command = new SlashCommandBuilder()
  .setName('setup').setDescription('Open the ticket bot control panel: settings, ticket types, panels, blacklist')
  .setDefaultMemberPermissions(P.ManageGuild);

// ---------- small builders ----------
const row = (...c) => new ActionRowBuilder().addComponents(...c);
const btn = (id, label, { emoji, style = ButtonStyle.Secondary, disabled = false } = {}) => {
  const b = new ButtonBuilder().setCustomId(id).setLabel(label).setStyle(style).setDisabled(disabled);
  if (emoji) b.setEmoji(emoji);
  return b;
};
const back = (to = 'setup:home', label = 'Back') => btn(to, label, { emoji: '↩️' });
const input = (id, label, style, value, max, { required = false, placeholder = '' } = {}) => {
  const t = new TextInputBuilder().setCustomId(id).setLabel(label).setStyle(style).setMaxLength(max).setRequired(required);
  if (value !== null && value !== undefined && value !== '') t.setValue(String(value).slice(0, max));
  if (placeholder) t.setPlaceholder(placeholder.slice(0, 100));
  return row(t);
};
const modal = (id, title, ...rows) => new ModalBuilder().setCustomId(id).setTitle(title.slice(0, 45)).addComponents(...rows);
const typeLabel = (t) => `${t.emoji ? `${t.emoji} ` : ''}**${t.name}**`;
const roles = (ids) => (ids.length ? ids.map((r) => `<@&${r}>`).join(' ') : '*none*');
const emojiOpt = (e) => {
  if (!e) return {};
  const m = /^<(a?):(\w+):(\d+)>$/.exec(e);
  return { emoji: m ? { id: m[3], name: m[2], animated: !!m[1] } : { name: e } };
};
const STYLE_NAMES = { Primary: 'Blurple', Secondary: 'Grey', Success: 'Green', Danger: 'Red' };

const embed = (ctx, title) => new EmbedBuilder().setColor(ctx.color()).setAuthor({ name: `${ctx.brandName()} · Setup` }).setTitle(title);

// Per-admin state between clicks (panel being built, delete confirmations). Ephemeral and short-lived.
const sessions = new Map();
const session = (userId) => {
  let s = sessions.get(userId);
  if (!s) sessions.set(userId, (s = {}));
  s.at = Date.now();
  for (const [k, v] of sessions) if (Date.now() - v.at > 60 * 60_000) sessions.delete(k);
  return s;
};

// ---------- screens ----------
function todo() {
  const s = settings.get();
  const list = getTypes();
  const out = [];
  if (!list.length) out.push('Create a ticket type (**Ticket types**)');
  else if (!list.some((t) => t.enabled)) out.push('Enable at least one ticket type');
  if (!s.staffRoleId && list.some((t) => !t.role_ids.length)) out.push('Some types have no roles and there is no head staff role: only admins see those tickets');
  if (!q.listPanels.all().length) out.push('Create a panel where people open tickets (**Panels**)');
  return out;
}

function homeView(ctx) {
  const t = todo();
  const e = embed(ctx, 'Ticket bot setup')
    .setDescription('Pick what to set up. Everything here can also be changed on the dashboard, and both stay in sync.')
    .addFields(
      { name: 'Ticket types', value: String(getTypes().length), inline: true },
      { name: 'Panels', value: String(q.listPanels.all().length), inline: true },
      { name: 'Blocked users', value: String(q.listBlacklist.all().length), inline: true },
      { name: t.length ? 'Still to do' : 'Status', value: t.length ? t.map((x) => `• ${x}`).join('\n') : '✅ Ready to take tickets.' },
    );
  return {
    embeds: [e],
    components: [
      row(btn('setup:general', 'General', { emoji: '⚙️', style: ButtonStyle.Primary }), btn('setup:types', 'Ticket types', { emoji: '🎫', style: ButtonStyle.Primary }),
        btn('setup:panels', 'Panels', { emoji: '📋', style: ButtonStyle.Primary })),
      row(btn('setup:blacklist', 'Blacklist', { emoji: '🚫' }), btn('setup:stats', 'Stats', { emoji: '📊' }),
        new ButtonBuilder().setLabel('Dashboard').setStyle(ButtonStyle.Link).setURL(`${cfg.baseUrl}/#/settings`)),
    ],
  };
}

function generalView(ctx) {
  const s = settings.get();
  const g = ctx.guild();
  const e = embed(ctx, '⚙️ General')
    .setDescription('Use the pickers to set roles and channels (clear a picker to unset it). The buttons open short forms.')
    .addFields(
      { name: 'Head staff role', value: s.staffRoleId ? `<@&${s.staffRoleId}>` : '*none — admins only*', inline: true },
      { name: 'Default category', value: s.categoryId ? `<#${s.categoryId}>` : '*none*', inline: true },
      { name: 'Log channel', value: s.logChannelId ? `<#${s.logChannelId}>` : '*none*', inline: true },
      { name: 'Limits & closing', value: `${s.maxOpen} open ticket(s) per user · channel deleted ${s.closeDelaySeconds}s after closing\n`
        + `Auto-close: ${s.autoCloseHours ? `warn after ${s.autoCloseHours}h quiet, close ${s.autoCloseGraceHours}h later` : 'off'}` },
      { name: 'On close', value: `Rating request: ${s.ratings ? 'on' : 'off'} · Summary DM: ${s.dmOnClose ? 'on' : 'off'}`, inline: true },
      { name: 'Branding', value: `${s.brandName || `${g?.name || 'Server name'} *(server name)*`} · ${s.embedColor}`, inline: true },
      { name: 'Messages', value: `Default panel: **${s.panelTitle}**\nUnder new tickets: ${s.welcomeMessage ? `“${s.welcomeMessage}”` : '*nothing*'}\nDefault question: “${s.defaultQuestion}”`.slice(0, 1024) },
    );
  const staff = new RoleSelectMenuBuilder().setCustomId('setup:g:staff').setPlaceholder('Head staff role (sees every ticket)').setMinValues(0).setMaxValues(1);
  if (s.staffRoleId) staff.setDefaultRoles(s.staffRoleId);
  const cat = new ChannelSelectMenuBuilder().setCustomId('setup:g:cat').setPlaceholder('Default category for ticket channels')
    .setChannelTypes(ChannelType.GuildCategory).setMinValues(0).setMaxValues(1);
  if (s.categoryId) cat.setDefaultChannels(s.categoryId);
  const log = new ChannelSelectMenuBuilder().setCustomId('setup:g:log').setPlaceholder('Log channel for closed-ticket transcripts')
    .setChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement).setMinValues(0).setMaxValues(1);
  if (s.logChannelId) log.setDefaultChannels(s.logChannelId);
  const onOff = (v) => (v ? ButtonStyle.Success : ButtonStyle.Secondary);
  return {
    embeds: [e],
    components: [
      row(staff), row(cat), row(log),
      row(btn('setup:g:limits', 'Limits & closing', { emoji: '⏱️' }), btn('setup:g:brand', 'Branding', { emoji: '🎨' }), btn('setup:g:msgs', 'Messages', { emoji: '💬' }),
        btn('setup:g:ratings', `Rating: ${s.ratings ? 'on' : 'off'}`, { emoji: '⭐', style: onOff(s.ratings) }),
        btn('setup:g:dm', `Close DM: ${s.dmOnClose ? 'on' : 'off'}`, { emoji: '✉️', style: onOff(s.dmOnClose) })),
      row(back()),
    ],
  };
}

function typesView(ctx) {
  const list = getTypes();
  const e = embed(ctx, `🎫 Ticket types (${list.length}/${types.MAX_TYPES})`).setDescription(list.length
    ? list.map((t, i) => `${i + 1}. ${typeLabel(t)}${t.enabled ? '' : ' *(off)*'} — ${roles(t.role_ids)}${t.description ? `\n   ${t.description}` : ''}`).join('\n').slice(0, 4000)
    : 'No ticket types yet. Each type is one option on a panel, with its own team, category and form.');
  const comps = [];
  if (list.length) {
    comps.push(row(new StringSelectMenuBuilder().setCustomId('setup:t:pick').setPlaceholder('Pick a ticket type to edit')
      .addOptions(list.slice(0, 25).map((t) => ({ label: t.name.slice(0, 100), value: String(t.id), description: (t.description || (t.enabled ? 'Enabled' : 'Disabled')).slice(0, 100), ...emojiOpt(t.emoji) })))));
  }
  comps.push(row(btn('setup:t:new', 'New ticket type', { emoji: '➕', style: ButtonStyle.Success, disabled: list.length >= types.MAX_TYPES }), back()));
  return { embeds: [e], components: comps };
}

function typeView(ctx, t, { confirmDelete = false } = {}) {
  const open = q.openTickets.all(cfg.guildId).filter((x) => x.type_id === t.id).length;
  const qs = t.questions?.length ? t.questions : [{ label: `${settings.get().defaultQuestion} *(default)*`, style: 'paragraph', required: true }];
  const e = embed(ctx, `${t.emoji ? `${t.emoji} ` : ''}${t.name}`)
    .setDescription(t.description || '*No description*')
    .addFields(
      { name: 'Handled by', value: roles(t.role_ids) + (settings.get().staffRoleId ? ` + head staff` : ''), inline: true },
      { name: 'Category', value: t.category_id ? `<#${t.category_id}>` : '*default*', inline: true },
      { name: 'Shown', value: `${t.enabled ? 'Yes' : 'No (disabled)'} · ${STYLE_NAMES[t.style]} button`, inline: true },
      { name: 'Form', value: ['Subject', ...qs.map((x) => `${x.label}${x.required === false ? ' *(optional)*' : ''}`)].map((x) => `• ${x}`).join('\n').slice(0, 1024) },
      { name: 'Open tickets', value: String(open), inline: true },
    );
  if (confirmDelete) {
    e.addFields({ name: '⚠️ Delete this ticket type?', value: `It disappears from every panel.${open ? ` Its ${open} open ticket(s) stay open; only head staff and admins can handle them.` : ''}` });
    return { embeds: [e], components: [row(btn(`setup:ty:delok:${t.id}`, 'Yes, delete it', { style: ButtonStyle.Danger }), btn(`setup:ty:view:${t.id}`, 'Cancel'))] };
  }
  const roleSel = new RoleSelectMenuBuilder().setCustomId(`setup:ty:roles:${t.id}`).setPlaceholder('Roles that handle this type (none = head staff only)').setMinValues(0).setMaxValues(25);
  if (t.role_ids.length) roleSel.setDefaultRoles(...t.role_ids.slice(0, 25));
  const cat = new ChannelSelectMenuBuilder().setCustomId(`setup:ty:cat:${t.id}`).setPlaceholder('Category for its ticket channels (empty = default)')
    .setChannelTypes(ChannelType.GuildCategory).setMinValues(0).setMaxValues(1);
  if (t.category_id) cat.setDefaultChannels(t.category_id);
  const style = new StringSelectMenuBuilder().setCustomId(`setup:ty:style:${t.id}`).setPlaceholder('Button colour (for button panels)')
    .addOptions(types.STYLES.map((s) => ({ label: `${STYLE_NAMES[s]} button`, value: s, default: s === t.style })));
  const list = getTypes();
  const idx = list.findIndex((x) => x.id === t.id);
  return {
    embeds: [e],
    components: [
      row(roleSel), row(cat), row(style),
      row(btn(`setup:ty:edit:${t.id}`, 'Name & description', { emoji: '✏️' }), btn(`setup:ty:form:${t.id}`, 'Form questions', { emoji: '📝' }),
        btn(`setup:ty:toggle:${t.id}`, t.enabled ? 'Disable' : 'Enable', { emoji: t.enabled ? '⏸️' : '▶️', style: t.enabled ? ButtonStyle.Secondary : ButtonStyle.Success }),
        btn(`setup:ty:up:${t.id}`, 'Up', { emoji: '⬆️', disabled: idx <= 0 }), btn(`setup:ty:down:${t.id}`, 'Down', { emoji: '⬇️', disabled: idx >= list.length - 1 })),
      row(back('setup:types', 'All types'), btn(`setup:ty:del:${t.id}`, 'Delete', { emoji: '🗑️', style: ButtonStyle.Danger })),
    ],
  };
}

function typeModal(t) {
  return modal(t ? `setup:m:type:${t.id}` : 'setup:m:newtype', t ? `Edit: ${t.name}` : 'New ticket type',
    input('name', 'Name', TextInputStyle.Short, t?.name, 80, { required: true, placeholder: 'e.g. Miscellaneous Support' }),
    input('emoji', 'Emoji (optional)', TextInputStyle.Short, t?.emoji, 64, { placeholder: '❓ or <:name:123456789012345678>' }),
    input('description', 'Description (shown under it in the dropdown)', TextInputStyle.Short, t?.description, 100, { placeholder: 'Use this ticket for any questions or support.' }));
}

function formModal(t) {
  return modal(`setup:m:form:${t.id}`, `Form: ${t.name}`,
    input('questions', 'One question per line (up to 4)', TextInputStyle.Paragraph, types.questionsToText(t.questions), 1000,
      { placeholder: 'Question | short or long | required or optional | hint' }));
}

function panelsView(ctx) {
  const list = ctx.listPanels();
  const s = settings.get();
  const e = embed(ctx, '📋 Panels').setDescription(list.length
    ? list.map((p) => `• <#${p.channel_id}> — **${p.title || s.panelTitle}** · ${p.mode === 'select' ? 'dropdown' : 'buttons'}\n   ${p.types.map((id) => getType(id)?.name).filter(Boolean).join(', ') || '*no types*'}`).join('\n').slice(0, 4000)
    : 'A panel is the message people use to open a ticket: a dropdown (or buttons) with the ticket types you choose. Make one per purpose, e.g. **Support** and **Reports**.');
  const comps = [];
  if (list.length) {
    comps.push(row(new StringSelectMenuBuilder().setCustomId('setup:p:pick').setPlaceholder('Pick a panel to edit')
      .addOptions(list.slice(0, 25).map((p) => ({ label: (p.title || s.panelTitle).slice(0, 100), value: p.message_id, description: `#${p.channel_name}`.slice(0, 100) })))));
  }
  comps.push(row(btn('setup:p:new', 'New panel', { emoji: '➕', style: ButtonStyle.Success, disabled: !getTypes().length }), back()));
  if (!getTypes().length) e.addFields({ name: 'First', value: 'Create your ticket types, then come back here.' });
  return { embeds: [e], components: comps };
}

// Panel builder: pick channel, types and style; "Edit text" for the rest; the preview updates as you go.
function builderView(ctx, d, { confirmDelete = false } = {}) {
  const chosen = new Set(d.type_ids);
  const ready = !!d.channelId && chosen.size > 0;
  const info = embed(ctx, d.editing ? '📋 Edit panel' : '📋 New panel').setDescription([
    d.editing ? `Posted in <#${d.channelId}>.` : `**Channel:** ${d.channelId ? `<#${d.channelId}>` : '*pick one below*'}`,
    `**Ticket types:** ${d.type_ids.map((id) => getType(id)?.name).filter(Boolean).join(', ') || '*pick at least one below*'}`,
    `**Style:** ${d.mode === 'select' ? 'dropdown menu' : 'buttons'}${d.show_list ? ' · types also listed in the text' : ''}`,
    '', 'Preview of the panel message ⬇️ — use **Edit text** for the title, text, colour, footer and dropdown placeholder.',
  ].join('\n'));
  const parsed = panels.parse({ ...d, type_ids: JSON.stringify(d.type_ids), show_list: d.show_list ? 1 : 0 });
  const preview = ctx.buildPanel(parsed);
  const previewEmbed = EmbedBuilder.from(preview.embeds[0]);
  const opts = panels.typesOf(parsed);
  if (opts.length) {
    previewEmbed.addFields({
      name: d.mode === 'select' ? `▾ ${d.placeholder || 'Select a ticket type'}` : 'Buttons',
      value: opts.map((t) => `${t.emoji ? `${t.emoji} ` : ''}**${t.name}**${d.mode === 'select' && t.description ? ` — ${t.description}` : ''}`).join('\n').slice(0, 1024),
    });
  }
  if (confirmDelete) {
    return { embeds: [info.setFooter({ text: 'Delete this panel? The message is removed from Discord.' }), previewEmbed],
      components: [row(btn('setup:pd:delok', 'Yes, delete it', { style: ButtonStyle.Danger }), btn('setup:pd:view', 'Cancel'))] };
  }
  const comps = [];
  if (!d.editing) {
    const ch = new ChannelSelectMenuBuilder().setCustomId('setup:pd:channel').setPlaceholder('Channel to post the panel in')
      .setChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement).setMinValues(1).setMaxValues(1);
    if (d.channelId) ch.setDefaultChannels(d.channelId);
    comps.push(row(ch));
  }
  const all = getTypes().slice(0, 25);
  if (all.length) comps.push(row(new StringSelectMenuBuilder().setCustomId('setup:pd:types').setPlaceholder('Ticket types on this panel')
    .setMinValues(1).setMaxValues(all.length).addOptions(all.map((t) => ({
      label: t.name.slice(0, 100), value: String(t.id), default: chosen.has(t.id),
      description: (t.enabled ? t.description || 'No description' : 'Disabled — enable it under Ticket types').slice(0, 100), ...emojiOpt(t.emoji),
    })))));
  comps.push(row(new StringSelectMenuBuilder().setCustomId('setup:pd:mode').addOptions(
    { label: 'Dropdown menu', value: 'select', description: 'One menu listing the types with their descriptions', default: d.mode === 'select' },
    { label: 'Buttons', value: 'buttons', description: 'One button per type', default: d.mode === 'buttons' },
  )));
  comps.push(row(
    btn('setup:pd:save', d.editing ? 'Save changes' : 'Post panel', { emoji: '✅', style: ButtonStyle.Success, disabled: !ready }),
    btn('setup:pd:text', 'Edit text', { emoji: '✏️', style: ButtonStyle.Primary }),
    btn('setup:pd:list', d.show_list ? 'Type list: on' : 'Type list: off', { emoji: '📃', style: d.show_list ? ButtonStyle.Success : ButtonStyle.Secondary }),
    ...(d.editing ? [btn('setup:pd:del', 'Delete', { emoji: '🗑️', style: ButtonStyle.Danger })] : []),
    back('setup:panels', 'Cancel'),
  ));
  return { embeds: [info, previewEmbed], components: comps };
}

function panelTextModal(d) {
  const s = settings.get();
  return modal('setup:m:ptext', 'Panel text',
    input('title', 'Title', TextInputStyle.Short, d.title ?? s.panelTitle, 256, { required: true }),
    input('description', 'Text (**bold**, *italics* and new lines work)', TextInputStyle.Paragraph, d.description ?? s.panelDescription, 4000, { required: true }),
    input('placeholder', 'Dropdown placeholder', TextInputStyle.Short, d.placeholder ?? 'Select a ticket type', 150),
    input('color', 'Side colour, e.g. #4caf50 (empty = default)', TextInputStyle.Short, d.color, 7),
    input('footer', 'Footer (optional)', TextInputStyle.Short, d.footer, 2048));
}

function blacklistView(ctx) {
  const list = q.listBlacklist.all();
  const e = embed(ctx, '🚫 Blacklist').setDescription(list.length
    ? list.slice(0, 30).map((b) => `• <@${b.user_id}>${b.reason ? ` — ${b.reason}` : ''} *(by ${b.added_by || '—'})*`).join('\n') + (list.length > 30 ? `\n…and ${list.length - 30} more (see the dashboard)` : '')
    : 'Nobody is blocked. Blocked users can\'t open tickets.');
  const comps = [row(new UserSelectMenuBuilder().setCustomId('setup:bl:add').setPlaceholder('🚫 Block a user…').setMaxValues(1))];
  if (list.length) {
    comps.push(row(new StringSelectMenuBuilder().setCustomId('setup:bl:remove').setPlaceholder('✅ Unblock…').setMaxValues(Math.min(list.length, 25))
      .addOptions(list.slice(0, 25).map((b) => ({ label: (b.user_name || b.user_id).slice(0, 100), value: b.user_id, description: (b.reason || 'No reason').slice(0, 100) })))));
  }
  comps.push(row(back()));
  return { embeds: [e], components: comps };
}

function statsView(ctx) {
  const s = ctx.weekStats();
  return {
    embeds: [embed(ctx, '📊 Last 7 days').addFields(
      { name: 'Opened', value: String(s.opened), inline: true },
      { name: 'Closed', value: String(s.closed), inline: true },
      { name: 'Open now', value: String(s.open), inline: true },
      { name: 'Avg first response', value: ctx.fmtDur(s.frt), inline: true },
      { name: 'Avg rating', value: s.rating ? `${s.rating.toFixed(2)} ★` : '—', inline: true },
    ).setDescription(`[Full analytics on the dashboard](${cfg.baseUrl}/#/analytics)`)],
    components: [row(back())],
  };
}

// ---------- entry points ----------
const fail = (i, msg) => i.reply({ content: `❌ ${msg}`, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });

async function open(i, ctx) {
  if (!i.memberPermissions?.has(P.ManageGuild)) return fail(i, 'You need the Manage Server permission.');
  return i.reply({ ...homeView(ctx), flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
}

// Show a screen in place of the current one (buttons, menus, and forms opened from the panel).
const show = (i, view) => i.update({ content: '', ...view, allowedMentions: { parse: [] } });
// Apply a settings change, then re-show `view`; on a validation error say why and leave the screen alone.
async function apply(i, result, view) {
  if (result?.error) return fail(i, result.error);
  return show(i, view());
}
const num = (i, k) => {
  const v = i.fields.getTextInputValue(k).trim();
  return v === '' ? null : Number(v);
};

async function route(i, ctx) {
  if (!i.memberPermissions?.has(P.ManageGuild)) return fail(i, 'You need the Manage Server permission.');
  const [, a, b, c] = i.customId.split(':');
  const sess = session(i.user.id);
  const v = i.values;

  // navigation
  if (a === 'home') return show(i, homeView(ctx));
  if (a === 'general') return show(i, generalView(ctx));
  if (a === 'types') return show(i, typesView(ctx));
  if (a === 'panels') return show(i, panelsView(ctx));
  if (a === 'blacklist') return show(i, blacklistView(ctx));
  if (a === 'stats') return show(i, statsView(ctx));
  const G = () => generalView(ctx);

  // general
  if (a === 'g') {
    switch (b) {
      case 'staff': return apply(i, settings.update({ staffRoleId: v[0] || null }), G);
      case 'cat': return apply(i, settings.update({ categoryId: v[0] || null }), G);
      case 'log': return apply(i, settings.update({ logChannelId: v[0] || null }), G);
      case 'ratings': return apply(i, settings.update({ ratings: !settings.get().ratings }), G);
      case 'dm': return apply(i, settings.update({ dmOnClose: !settings.get().dmOnClose }), G);
      case 'limits': {
        const s = settings.get();
        return i.showModal(modal('setup:m:limits', 'Limits & closing',
          input('maxOpen', 'Open tickets allowed per user (1–25)', TextInputStyle.Short, s.maxOpen, 2, { required: true }),
          input('closeDelaySeconds', 'Seconds before a closed channel is deleted', TextInputStyle.Short, s.closeDelaySeconds, 2, { required: true }),
          input('autoCloseHours', 'Inactivity warning after hours (0 = off)', TextInputStyle.Short, s.autoCloseHours, 3, { required: true }),
          input('autoCloseGraceHours', 'Then close after hours', TextInputStyle.Short, s.autoCloseGraceHours, 3, { required: true })));
      }
      case 'brand': {
        const s = settings.get();
        return i.showModal(modal('setup:m:brand', 'Branding',
          input('brandName', 'Brand name (empty = server name)', TextInputStyle.Short, s.brandName, 60, { placeholder: ctx.guild()?.name || '' }),
          input('embedColor', 'Embed colour, e.g. #85a16b', TextInputStyle.Short, s.embedColor, 7, { required: true })));
      }
      case 'msgs': {
        const s = settings.get();
        return i.showModal(modal('setup:m:msgs', 'Messages',
          input('panelTitle', 'Default panel title', TextInputStyle.Short, s.panelTitle, 256, { required: true }),
          input('panelDescription', 'Default panel text', TextInputStyle.Paragraph, s.panelDescription, 1000, { required: true }),
          input('welcomeMessage', 'Line under a new ticket (empty = none)', TextInputStyle.Short, s.welcomeMessage, 200),
          input('defaultQuestion', 'Question for types with no form of their own', TextInputStyle.Short, s.defaultQuestion, 45, { required: true })));
      }
    }
  }

  // ticket types
  if (a === 't') {
    if (b === 'pick') { const t = getType(v[0]); return t ? show(i, typeView(ctx, t)) : show(i, typesView(ctx)); }
    if (b === 'new') return i.showModal(typeModal(null));
  }
  if (a === 'ty') {
    const t = getType(c);
    if (!t) return show(i, typesView(ctx));
    const T = () => typeView(ctx, getType(t.id));
    switch (b) {
      case 'view': return show(i, T());
      case 'roles': return apply(i, types.updateType(t.id, { role_ids: v }), T);
      case 'cat': return apply(i, types.updateType(t.id, { category_id: v[0] || null }), T);
      case 'style': return apply(i, types.updateType(t.id, { style: v[0] }), T);
      case 'toggle': return apply(i, types.updateType(t.id, { enabled: !t.enabled }), T);
      case 'up': case 'down': types.moveType(t.id, b); return show(i, T());
      case 'edit': return i.showModal(typeModal(t));
      case 'form': return i.showModal(formModal(t));
      case 'del': return show(i, typeView(ctx, t, { confirmDelete: true }));
      case 'delok': types.deleteType(t.id); return show(i, typesView(ctx));
    }
  }

  // panels
  if (a === 'p') {
    if (b === 'new') {
      sess.panel = { editing: null, channelId: null, title: null, description: null, placeholder: null, footer: null, color: null, mode: 'select', show_list: false, type_ids: [] };
      return show(i, builderView(ctx, sess.panel));
    }
    if (b === 'pick') {
      const p = ctx.listPanels().find((x) => x.message_id === v[0]);
      if (!p) return show(i, panelsView(ctx));
      sess.panel = { editing: p.message_id, channelId: p.channel_id, title: p.title, description: p.description, placeholder: p.placeholder,
        footer: p.footer, color: p.color, mode: p.mode, show_list: p.show_list, type_ids: p.type_ids || p.types };
      return show(i, builderView(ctx, sess.panel));
    }
  }
  if (a === 'pd') {
    const d = sess.panel;
    if (!d) return show(i, panelsView(ctx)); // session expired
    const B = () => builderView(ctx, d);
    switch (b) {
      case 'view': return show(i, B());
      case 'channel': d.channelId = v[0]; return show(i, B());
      case 'types': { const set = new Set(v.map(Number)); d.type_ids = getTypes().map((t) => t.id).filter((id) => set.has(id)); return show(i, B()); }
      case 'mode': d.mode = v[0]; return show(i, B());
      case 'list': d.show_list = !d.show_list; return show(i, B());
      case 'text': return i.showModal(panelTextModal(d));
      case 'del': return show(i, builderView(ctx, d, { confirmDelete: true }));
      case 'delok': await ctx.deletePanel(d.editing); sess.panel = null; return show(i, panelsView(ctx));
      case 'save': {
        const { row: r, error } = panels.validate(d);
        if (error) return fail(i, error);
        await i.deferUpdate();
        try {
          if (d.editing) await ctx.updatePanel(d.editing, r);
          else await ctx.postPanel(d.channelId, r);
        } catch (err) {
          return i.followUp({ content: `❌ Couldn't ${d.editing ? 'update' : 'post'} the panel in <#${d.channelId}>: ${err.message}. Does the bot have Send Messages and Embed Links there?`, flags: MessageFlags.Ephemeral });
        }
        const where = d.channelId;
        const edited = !!d.editing;
        sess.panel = null;
        const view = panelsView(ctx);
        view.embeds[0].setFooter({ text: edited ? 'Panel updated.' : 'Panel posted.' });
        await i.editReply({ content: `✅ Panel ${edited ? 'updated' : 'posted'} in <#${where}>.`, ...view, allowedMentions: { parse: [] } });
        return undefined;
      }
    }
  }

  // blacklist
  if (a === 'bl') {
    if (b === 'add') {
      const u = i.users.first();
      if (!u) return show(i, blacklistView(ctx));
      if (u.bot) return fail(i, 'Bots can\'t open tickets anyway.');
      return i.showModal(modal(`setup:m:bl:${u.id}`, `Block ${u.username}`, input('reason', 'Reason (optional, shown to them)', TextInputStyle.Short, '', 200)));
    }
    if (b === 'remove') { for (const id of v) q.removeBlacklist.run(id); return show(i, blacklistView(ctx)); }
  }

  // forms (modals)
  if (a === 'm') {
    switch (b) {
      case 'limits':
        return apply(i, settings.update(Object.fromEntries(['maxOpen', 'closeDelaySeconds', 'autoCloseHours', 'autoCloseGraceHours'].map((k) => [k, num(i, k)]))), G);
      case 'brand':
        return apply(i, settings.update({ brandName: i.fields.getTextInputValue('brandName').trim() || null, embedColor: i.fields.getTextInputValue('embedColor').trim() }), G);
      case 'msgs': {
        const f = (k) => i.fields.getTextInputValue(k).trim();
        return apply(i, settings.update({ panelTitle: f('panelTitle') || null, panelDescription: f('panelDescription') || null, welcomeMessage: f('welcomeMessage'), defaultQuestion: f('defaultQuestion') || null }), G);
      }
      case 'newtype': {
        const r = types.createType({ name: i.fields.getTextInputValue('name'), emoji: i.fields.getTextInputValue('emoji'), description: i.fields.getTextInputValue('description'), role_ids: [], questions: null });
        return r.error ? fail(i, r.error) : show(i, typeView(ctx, r.type));
      }
      case 'type': {
        const t = getType(c);
        if (!t) return show(i, typesView(ctx));
        const r = types.updateType(t.id, { name: i.fields.getTextInputValue('name'), emoji: i.fields.getTextInputValue('emoji') || null, description: i.fields.getTextInputValue('description') || null });
        return r.error ? fail(i, r.error) : show(i, typeView(ctx, r.type));
      }
      case 'form': {
        const t = getType(c);
        if (!t) return show(i, typesView(ctx));
        const qs = types.textToQuestions(i.fields.getTextInputValue('questions'));
        if (qs.length > types.MAX_QUESTIONS) return fail(i, `Up to ${types.MAX_QUESTIONS} questions (one per line).`);
        const r = types.updateType(t.id, { questions: qs.length ? qs : null });
        return r.error ? fail(i, r.error) : show(i, typeView(ctx, r.type));
      }
      case 'ptext': {
        const d = sess.panel;
        if (!d) return show(i, panelsView(ctx));
        const f = (k) => i.fields.getTextInputValue(k).trim() || null;
        const color = f('color');
        if (color && !/^#?[0-9a-f]{6}$/i.test(color)) return fail(i, 'Colour must be a hex colour like #4caf50');
        Object.assign(d, { title: f('title'), description: f('description'), placeholder: f('placeholder'), footer: f('footer'), color: color ? `#${color.replace(/^#/, '').toLowerCase()}` : null });
        return show(i, builderView(ctx, d));
      }
      case 'bl': {
        const u = await ctx.lookupUser(c);
        q.addBlacklist.run({ user_id: c, user_name: u?.name || null, reason: i.fields.getTextInputValue('reason').trim() || null, added_by: i.user.globalName || i.user.username, created_at: Date.now() });
        return show(i, blacklistView(ctx));
      }
    }
  }
  return undefined;
}

module.exports = { command, open, route };
