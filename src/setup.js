// /setup — configure everything from Discord (Manage Server only). Mirrors Settings on the dashboard:
// both write through src/settings.js and src/types.js, so a change in one shows up in the other immediately.
const {
  SlashCommandBuilder, PermissionFlagsBits: P, ChannelType, MessageFlags, EmbedBuilder,
  ModalBuilder, ActionRowBuilder, TextInputBuilder, TextInputStyle, StringSelectMenuBuilder,
} = require('discord.js');
const crypto = require('crypto');
const panels = require('./panels');
const cfg = require('./config');
const settings = require('./settings');
const types = require('./types');
const { getTypes, getType, q } = require('./db');

const NONE = /^(none|-|clear|remove)$/i;
const styleChoices = types.STYLES.map((s) => ({ name: { Primary: 'Blurple', Secondary: 'Grey', Success: 'Green', Danger: 'Red' }[s], value: s }));
const resettable = Object.entries(settings.DEFS).map(([k, d]) => ({ name: d.label.slice(0, 100), value: k }));

const panelOpt = (o) => o.setName('panel').setDescription('Panel').setRequired(true).setAutocomplete(true);
const panelLook = (s) => s
  .addStringOption((o) => o.setName('style').setDescription('Dropdown menu or buttons (default: dropdown)')
    .addChoices({ name: 'Dropdown menu', value: 'select' }, { name: 'Buttons', value: 'buttons' }))
  .addStringOption((o) => o.setName('color').setDescription('Side colour as hex, e.g. #4caf50 ("none" = default colour)').setMaxLength(7))
  .addBooleanOption((o) => o.setName('list_types').setDescription('Also list the types with their descriptions in the text'));
const typeOpt = (o) => o.setName('type').setDescription('Ticket type').setRequired(true).setAutocomplete(true);
const typeFields = (s, { create = false } = {}) => s
  .addStringOption((o) => o.setName('emoji').setDescription(create ? 'Button emoji, e.g. 💳 or <:name:id>' : 'Button emoji ("none" to remove)').setMaxLength(64))
  .addStringOption((o) => o.setName('description').setDescription(create ? 'Short line shown on the panel' : 'Short line on the panel ("none" to remove)').setMaxLength(100))
  .addChannelOption((o) => o.setName('category').setDescription('Category for this type\'s ticket channels').addChannelTypes(ChannelType.GuildCategory))
  .addStringOption((o) => o.setName('color').setDescription('Button colour').addChoices(...styleChoices))
  .addBooleanOption((o) => o.setName('enabled').setDescription('Show this type on the panel'));

const command = new SlashCommandBuilder()
  .setName('setup').setDescription('Set up the ticket bot (same as Settings on the dashboard)')
  .setDefaultMemberPermissions(P.ManageGuild)
  .addSubcommand((s) => s.setName('view').setDescription('Show the current setup and what is left to do'))
  .addSubcommand((s) => s.setName('general').setDescription('Roles, channels and limits')
    .addRoleOption((o) => o.setName('staff_role').setDescription('Head staff: sees and handles every ticket type'))
    .addChannelOption((o) => o.setName('category').setDescription('Default category for ticket channels').addChannelTypes(ChannelType.GuildCategory))
    .addChannelOption((o) => o.setName('log_channel').setDescription('Where closed-ticket transcripts are posted').addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement))
    .addIntegerOption((o) => o.setName('max_open').setDescription('Open tickets allowed per user').setMinValue(1).setMaxValue(25))
    .addBooleanOption((o) => o.setName('ratings').setDescription('Ask the opener for a 1–5 star rating on close'))
    .addBooleanOption((o) => o.setName('dm_on_close').setDescription('DM the opener a summary on close'))
    .addIntegerOption((o) => o.setName('close_delay').setDescription('Seconds before a closed ticket channel is deleted').setMinValue(0).setMaxValue(60))
    .addIntegerOption((o) => o.setName('auto_close_hours').setDescription('Warn after this many quiet hours (0 = off)').setMinValue(0).setMaxValue(720))
    .addIntegerOption((o) => o.setName('auto_close_grace_hours').setDescription('Close this many hours after the warning').setMinValue(1).setMaxValue(720)))
  .addSubcommand((s) => s.setName('branding').setDescription('Name and colour')
    .addStringOption((o) => o.setName('name').setDescription('Brand name ("none" = use the server name)').setMaxLength(60))
    .addStringOption((o) => o.setName('color').setDescription('Embed colour as hex, e.g. #85a16b').setMaxLength(7)))
  .addSubcommand((s) => s.setName('messages').setDescription('Edit the panel text, welcome line and default question'))
  .addSubcommand((s) => s.setName('reset').setDescription('Put one setting back to its default (or clear it)')
    .addStringOption((o) => o.setName('setting').setDescription('Setting').setRequired(true).addChoices(...resettable)))
  .addSubcommandGroup((g) => g.setName('panel').setDescription('Ticket panels: a message with a dropdown or buttons to open tickets')
    .addSubcommand((s) => panelLook(s.setName('create').setDescription('Create a panel: pick a channel, then write its text and choose its ticket types')
      .addChannelOption((o) => o.setName('channel').setDescription('Channel to post in (default: this one)').addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement))))
    .addSubcommand((s) => panelLook(s.setName('edit').setDescription('Change a panel\'s text, style or ticket types').addStringOption(panelOpt)))
    .addSubcommand((s) => s.setName('delete').setDescription('Delete a panel message').addStringOption(panelOpt))
    .addSubcommand((s) => s.setName('list').setDescription('List posted panels')))
  .addSubcommandGroup((g) => g.setName('type').setDescription('Ticket types (one panel button each)')
    .addSubcommand((s) => s.setName('list').setDescription('List ticket types'))
    .addSubcommand((s) => typeFields(s.setName('add').setDescription('Create a ticket type')
      .addStringOption((o) => o.setName('name').setDescription('Name, e.g. Billing').setRequired(true).setMaxLength(80))
      .addRoleOption((o) => o.setName('role').setDescription('Role that handles it (add more with /setup type roles)')), { create: true }))
    .addSubcommand((s) => typeFields(s.setName('edit').setDescription('Change a ticket type').addStringOption(typeOpt)
      .addStringOption((o) => o.setName('name').setDescription('New name').setMaxLength(80))
      .addBooleanOption((o) => o.setName('clear_category').setDescription('Use the default category again'))))
    .addSubcommand((s) => s.setName('roles').setDescription('Add or remove a handling role').addStringOption(typeOpt)
      .addStringOption((o) => o.setName('action').setDescription('What to do').setRequired(true)
        .addChoices({ name: 'Add role', value: 'add' }, { name: 'Remove role', value: 'remove' }, { name: 'Remove all roles', value: 'clear' }))
      .addRoleOption((o) => o.setName('role').setDescription('Role')))
    .addSubcommand((s) => s.setName('form').setDescription('Edit the questions asked when someone opens this type').addStringOption(typeOpt))
    .addSubcommand((s) => s.setName('move').setDescription('Move a type up or down on the panel').addStringOption(typeOpt)
      .addStringOption((o) => o.setName('direction').setDescription('Direction').setRequired(true).addChoices({ name: 'Up', value: 'up' }, { name: 'Down', value: 'down' })))
    .addSubcommand((s) => s.setName('delete').setDescription('Delete a ticket type (open tickets stay open)').addStringOption(typeOpt)));

function panelsText(ctx) {
  const list = ctx.listPanels();
  if (!list.length) return '*No panels yet.* Create one with `/setup panel create`.';
  return list.map((p) => `• <#${p.channel_id}> — **${p.title || settings.get().panelTitle}** · ${p.mode === 'select' ? 'dropdown' : 'buttons'} · `
    + `${p.types.map((id) => getType(id)?.name).filter(Boolean).join(', ') || '*no types*'}`).join('\n');
}

const typeLabel = (t) => `${t.emoji ? `${t.emoji} ` : ''}**${t.name}**`;
const roleList = (ids) => (ids.length ? ids.map((r) => `<@&${r}>`).join(' ') : '*none*');

function typesText() {
  const list = getTypes();
  if (!list.length) return '*No ticket types yet.* Create one with `/setup type add`.';
  return list.map((t, i) => `${i + 1}. ${typeLabel(t)}${t.enabled ? '' : ' *(disabled)*'} — roles: ${roleList(t.role_ids)}`
    + `${t.category_id ? ` · <#${t.category_id}>` : ''} · ${t.questions?.length || 1} question(s)`).join('\n').slice(0, 4000);
}

function viewEmbed(ctx) {
  const s = settings.get();
  const g = ctx.guild();
  const list = getTypes();
  const todo = [];
  if (!list.length) todo.push('Create a ticket type: `/setup type add`');
  else if (!list.some((t) => t.enabled)) todo.push('Enable at least one ticket type: `/setup type edit enabled:True`');
  if (!s.staffRoleId && list.some((t) => !t.role_ids.length)) todo.push('Some types have no handling role and there is no head staff role: only admins will see those tickets (`/setup general staff_role:` or `/setup type roles`)');
  if (!q.listPanels.all().length) todo.push('Post a panel: `/setup panel create`');
  const ch = (id, kind) => (id ? (g?.channels.cache.has(id) ? `<#${id}>` : `⚠️ deleted ${kind}`) : '*not set*');
  return new EmbedBuilder().setColor(ctx.color()).setAuthor({ name: ctx.brandName() }).setTitle('Ticket bot setup')
    .addFields(
      { name: 'Head staff role', value: s.staffRoleId ? (g?.roles.cache.has(s.staffRoleId) ? `<@&${s.staffRoleId}>` : '⚠️ deleted role') : '*not set — admins only*', inline: true },
      { name: 'Default category', value: ch(s.categoryId, 'category'), inline: true },
      { name: 'Log channel', value: ch(s.logChannelId, 'channel'), inline: true },
      { name: 'Open tickets per user', value: String(s.maxOpen), inline: true },
      { name: 'On close', value: `${s.ratings ? 'rating ✓' : 'rating ✗'} · ${s.dmOnClose ? 'DM ✓' : 'DM ✗'} · delete after ${s.closeDelaySeconds}s`, inline: true },
      { name: 'Auto-close', value: s.autoCloseHours ? `warn after ${s.autoCloseHours}h, close ${s.autoCloseGraceHours}h later` : 'off', inline: true },
      { name: 'Branding', value: `${s.brandName || `*server name* (${g?.name || '—'})`} · ${s.embedColor}`, inline: true },
      { name: 'Panels', value: panelsText(ctx).slice(0, 1024) },
      { name: `Ticket types (${list.length}/${types.MAX_TYPES})`, value: typesText().slice(0, 1024) },
      { name: todo.length ? 'Still to do' : 'Status', value: (todo.length ? todo.map((x) => `• ${x}`).join('\n') : '✅ Ready to take tickets.').slice(0, 1024) },
    )
    .setFooter({ text: 'Everything here can also be changed on the dashboard → Settings' })
    .setDescription(`[Open dashboard settings](${cfg.baseUrl}/#/settings)`);
}

const input = (id, label, style, value, max, required = false, placeholder = '') => {
  const t = new TextInputBuilder().setCustomId(id).setLabel(label).setStyle(style).setMaxLength(max).setRequired(required);
  if (value) t.setValue(String(value).slice(0, max));
  if (placeholder) t.setPlaceholder(placeholder.slice(0, 100));
  return new ActionRowBuilder().addComponents(t);
};

function messagesModal() {
  const s = settings.get();
  return new ModalBuilder().setCustomId('setup:messages').setTitle('Bot messages').addComponents(
    input('panelTitle', 'Panel title', TextInputStyle.Short, s.panelTitle, 256, true),
    input('panelDescription', 'Panel text', TextInputStyle.Paragraph, s.panelDescription, 1000, true),
    input('welcomeMessage', 'Line under a new ticket (empty = none)', TextInputStyle.Short, s.welcomeMessage, 200),
    input('defaultQuestion', 'Question for types with no form of their own', TextInputStyle.Short, s.defaultQuestion, 45, true),
  );
}

function formModal(type) {
  return new ModalBuilder().setCustomId(`setup:form:${type.id}`).setTitle(`Form: ${type.name}`.slice(0, 45)).addComponents(
    input('questions', 'One question per line (up to 4)', TextInputStyle.Paragraph, types.questionsToText(type.questions), 1000, false,
      'Question | short or long | required or optional | hint'),
  );
}

const fail = (i, msg) => i.reply({ content: `❌ ${msg}`, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
const ok = (i, msg) => i.reply({ content: `✅ ${msg}`, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });

async function handle(i, ctx) {
  if (!i.memberPermissions?.has(P.ManageGuild)) return fail(i, 'You need the Manage Server permission.');
  const o = i.options;
  const group = o.getSubcommandGroup(false);
  const sub = o.getSubcommand();

  if (!group) {
    switch (sub) {
      case 'view':
        return i.reply({ embeds: [viewEmbed(ctx)], flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
      case 'general': {
        const patch = {};
        const map = { staff_role: 'staffRoleId', category: 'categoryId', log_channel: 'logChannelId' };
        for (const [opt, key] of Object.entries(map)) { const v = o.get(opt)?.value; if (v) patch[key] = v; }
        const nums = { max_open: 'maxOpen', close_delay: 'closeDelaySeconds', auto_close_hours: 'autoCloseHours', auto_close_grace_hours: 'autoCloseGraceHours' };
        for (const [opt, key] of Object.entries(nums)) { const v = o.getInteger(opt); if (v !== null) patch[key] = v; }
        for (const [opt, key] of Object.entries({ ratings: 'ratings', dm_on_close: 'dmOnClose' })) { const v = o.getBoolean(opt); if (v !== null) patch[key] = v; }
        if (!Object.keys(patch).length) return i.reply({ embeds: [viewEmbed(ctx)], flags: MessageFlags.Ephemeral });
        const r = settings.update(patch);
        return r.error ? fail(i, r.error) : ok(i, `Saved ${Object.keys(patch).map((k) => settings.DEFS[k].label.toLowerCase()).join(', ')}.`);
      }
      case 'branding': {
        const patch = {};
        const name = o.getString('name');
        const color = o.getString('color');
        if (name !== null) patch.brandName = NONE.test(name) ? null : name;
        if (color !== null) patch.embedColor = color;
        if (!Object.keys(patch).length) return fail(i, 'Give a name and/or a colour.');
        const r = settings.update(patch);
        return r.error ? fail(i, r.error) : ok(i, `Branding saved: **${ctx.brandName()}** · ${r.values.embedColor}`);
      }
      case 'messages':
        return i.showModal(messagesModal());
      case 'reset': {
        const key = o.getString('setting', true);
        const r = settings.reset(key);
        return r.error ? fail(i, r.error) : ok(i, `${settings.DEFS[key].label} reset to its default.`);
      }
    }
    return undefined;
  }

  if (group === 'panel') return handlePanel(i, ctx, sub);

  // ---- /setup type … ----
  if (sub === 'list') return i.reply({ content: typesText(), flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });

  if (sub === 'add') {
    const role = o.getRole('role');
    const r = types.createType({
      name: o.getString('name', true), emoji: o.getString('emoji'), description: o.getString('description'),
      category_id: o.getChannel('category')?.id || null, style: o.getString('color') || 'Primary',
      enabled: o.getBoolean('enabled') ?? true, role_ids: role ? [role.id] : [], questions: null,
    });
    if (r.error) return fail(i, r.error);
    const hint = getTypes().length === 1 && !q.listPanels.all().length ? '\nNext: `/setup type form` to set its questions, then `/setup panel create` to post a panel.' : '';
    return ok(i, `Created ${typeLabel(r.type)} — handled by ${roleList(r.type.role_ids)}.${hint}`);
  }

  const type = getType(o.getString('type', true)) || getTypes().find((t) => t.name.toLowerCase() === o.getString('type', true).toLowerCase());
  if (!type) return fail(i, 'Unknown ticket type. Pick one from the list.');

  switch (sub) {
    case 'edit': {
      const patch = {};
      const name = o.getString('name');
      const emoji = o.getString('emoji');
      const desc = o.getString('description');
      if (name !== null) patch.name = name;
      if (emoji !== null) patch.emoji = NONE.test(emoji) ? null : emoji;
      if (desc !== null) patch.description = NONE.test(desc) ? null : desc;
      if (o.getChannel('category')) patch.category_id = o.getChannel('category').id;
      if (o.getBoolean('clear_category')) patch.category_id = null;
      if (o.getString('color')) patch.style = o.getString('color');
      if (o.getBoolean('enabled') !== null) patch.enabled = o.getBoolean('enabled');
      if (!Object.keys(patch).length) return fail(i, 'Nothing to change — pick at least one option.');
      const r = types.updateType(type.id, patch);
      return r.error ? fail(i, r.error) : ok(i, `Saved ${typeLabel(r.type)}.`);
    }
    case 'roles': {
      const action = o.getString('action', true);
      const role = o.getRole('role');
      if (action !== 'clear' && !role) return fail(i, 'Pick a role.');
      let ids = type.role_ids;
      if (action === 'add') ids = [...new Set([...ids, role.id])];
      if (action === 'remove') ids = ids.filter((r) => r !== role.id);
      if (action === 'clear') ids = [];
      const r = types.updateType(type.id, { role_ids: ids });
      return r.error ? fail(i, r.error) : ok(i, `${typeLabel(r.type)} is handled by ${roleList(r.type.role_ids)}.`
        + ' New tickets use this right away; open tickets keep their current access until transferred.');
    }
    case 'form':
      return i.showModal(formModal(type));
    case 'move':
      types.moveType(type.id, o.getString('direction', true));
      return ok(i, `Moved ${typeLabel(type)} ${o.getString('direction', true)}.`);
    case 'delete': {
      const open = q.openTickets.all(cfg.guildId).filter((t) => t.type_id === type.id).length;
      types.deleteType(type.id);
      return ok(i, `Deleted ${typeLabel(type)}.${open ? ` Its ${open} open ticket(s) stay open; only head staff and admins can handle them now.` : ''}`);
    }
  }
  return undefined;
}

// ---- /setup panel … ----
// create/edit run as a short wizard: slash options (channel, style, colour) → form (text) → menu (ticket types).
const drafts = new Map(); // id -> draft, kept 30 minutes
function newDraft(d) {
  const id = crypto.randomBytes(6).toString('hex');
  drafts.set(id, { ...d, at: Date.now() });
  for (const [k, v] of drafts) if (Date.now() - v.at > 30 * 60_000) drafts.delete(k);
  return id;
}

function panelModal(id, d) {
  const s = settings.get();
  return new ModalBuilder().setCustomId(`setup:panelmodal:${id}`).setTitle(d.editing ? 'Edit panel' : 'New panel').addComponents(
    input('title', 'Title', TextInputStyle.Short, d.title ?? s.panelTitle, 256, true),
    input('description', 'Text (**bold**, *italics* and new lines work)', TextInputStyle.Paragraph, d.description ?? s.panelDescription, 4000, true),
    input('placeholder', d.mode === 'select' ? 'Dropdown placeholder' : 'Dropdown placeholder (dropdowns only)', TextInputStyle.Short, d.placeholder ?? 'Select a ticket type', 150),
    input('footer', 'Footer (optional)', TextInputStyle.Short, d.footer, 2048),
  );
}

function typePicker(id, d) {
  const list = getTypes();
  const chosen = new Set(d.type_ids || []);
  return new ActionRowBuilder().addComponents(new StringSelectMenuBuilder().setCustomId(`setup:paneltypes:${id}`)
    .setPlaceholder('Ticket types on this panel').setMinValues(1).setMaxValues(Math.min(list.length, panels.MAX_OPTIONS))
    .addOptions(list.slice(0, panels.MAX_OPTIONS).map((t) => ({
      label: t.name.slice(0, 100), value: String(t.id), default: chosen.has(t.id),
      ...(t.description ? { description: t.description.slice(0, 100) } : {}),
      ...(t.emoji && !t.emoji.startsWith('<') ? { emoji: { name: t.emoji } } : {}),
    }))));
}

function lookOptions(i, d) {
  const style = i.options.getString('style');
  const color = i.options.getString('color');
  const list = i.options.getBoolean('list_types');
  if (style) d.mode = style;
  if (color !== null) {
    if (NONE.test(color)) d.color = null;
    else if (!/^#?[0-9a-f]{6}$/i.test(color.trim())) return 'Colour must be a hex colour like #4caf50';
    else d.color = `#${color.trim().replace(/^#/, '').toLowerCase()}`;
  }
  if (list !== null) d.show_list = list;
  return null;
}

async function handlePanel(i, ctx, sub) {
  if (sub === 'list') return i.reply({ content: panelsText(ctx), flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
  if (sub === 'create') {
    if (!getTypes().length) return fail(i, 'Create ticket types first: `/setup type add`.');
    const channel = i.options.getChannel('channel') || i.channel;
    const d = { channelId: channel.id, mode: 'select', color: null, show_list: false, type_ids: [] };
    const err = lookOptions(i, d);
    if (err) return fail(i, err);
    return i.showModal(panelModal(newDraft(d), d));
  }
  const p = ctx.listPanels().find((x) => x.message_id === i.options.getString('panel', true));
  if (!p) return fail(i, 'Unknown panel. Pick one from the list.');
  if (sub === 'delete') {
    await ctx.deletePanel(p.message_id);
    return ok(i, `Deleted the panel in <#${p.channel_id}>.`);
  }
  // edit
  const d = { editing: p.message_id, channelId: p.channel_id, mode: p.mode, color: p.color, show_list: p.show_list,
    title: p.title, description: p.description, placeholder: p.placeholder, footer: p.footer, type_ids: p.type_ids || p.types };
  const err = lookOptions(i, d);
  if (err) return fail(i, err);
  return i.showModal(panelModal(newDraft(d), d));
}

// Dropdowns that belong to /setup. Returns true if handled.
async function handleComponent(i, ctx) {
  if (!i.customId.startsWith('setup:paneltypes:')) return false;
  if (!i.memberPermissions?.has(P.ManageGuild)) { await fail(i, 'You need the Manage Server permission.'); return true; }
  const id = i.customId.split(':')[2];
  const d = drafts.get(id);
  if (!d) { await i.update({ content: '❌ This setup timed out. Run the command again.', components: [] }); return true; }
  // Keep the ticket types' own order.
  const picked = new Set(i.values.map(Number));
  const typeIds = getTypes().map((t) => t.id).filter((tid) => picked.has(tid));
  const { row, error } = panels.validate({ ...d, type_ids: typeIds });
  if (error) { await i.update({ content: `❌ ${error}`, components: [typePicker(id, d)] }); return true; }
  try {
    if (d.editing) await ctx.updatePanel(d.editing, row);
    else await ctx.postPanel(d.channelId, row);
  } catch (err) {
    await i.update({ content: `❌ Couldn't ${d.editing ? 'update' : 'post'} the panel in <#${d.channelId}>: ${err.message}`, components: [] });
    return true;
  }
  drafts.delete(id);
  const names = typeIds.map((tid) => getType(tid)?.name).join(', ');
  await i.update({ content: `✅ Panel ${d.editing ? 'updated' : 'posted'} in <#${d.channelId}> with: ${names}.`, components: [], allowedMentions: { parse: [] } });
  return true;
}

// Modal submits that belong to /setup. Returns true if handled.
async function handleModal(i) {
  if (!i.customId.startsWith('setup:')) return false;
  if (!i.memberPermissions?.has(P.ManageGuild)) { await fail(i, 'You need the Manage Server permission.'); return true; }
  if (i.customId === 'setup:messages') {
    const patch = {};
    for (const k of ['panelTitle', 'panelDescription', 'defaultQuestion']) patch[k] = i.fields.getTextInputValue(k).trim() || null;
    patch.welcomeMessage = i.fields.getTextInputValue('welcomeMessage').trim(); // empty = no line (not the default)
    const r = settings.update(patch);
    await (r.error ? fail(i, r.error) : ok(i, 'Messages saved. Posted panels have been updated.'));
    return true;
  }
  if (i.customId.startsWith('setup:panelmodal:')) {
    const id = i.customId.split(':')[2];
    const d = drafts.get(id);
    if (!d) { await fail(i, 'This setup timed out. Run the command again.'); return true; }
    for (const k of ['title', 'description', 'placeholder', 'footer']) d[k] = i.fields.getTextInputValue(k).trim() || null;
    if (!getTypes().length) { await fail(i, 'There are no ticket types. Create one with `/setup type add` first.'); return true; }
    await i.reply({
      content: `Now pick the ticket types for this panel in <#${d.channelId}> (they appear in the same order as your ticket types; use \`/setup type move\` to reorder).`,
      components: [typePicker(id, d)], flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] },
    });
    return true;
  }
  if (i.customId.startsWith('setup:form:')) {
    const type = getType(i.customId.split(':')[2]);
    if (!type) { await fail(i, 'That ticket type no longer exists.'); return true; }
    const questions = types.textToQuestions(i.fields.getTextInputValue('questions'));
    if (questions.length > types.MAX_QUESTIONS) { await fail(i, `Up to ${types.MAX_QUESTIONS} questions (one per line).`); return true; }
    const r = types.updateType(type.id, { questions: questions.length ? questions : null });
    await (r.error ? fail(i, r.error)
      : ok(i, `Form for ${typeLabel(r.type)} saved: Subject + ${questions.length ? questions.map((x) => `“${x.label}”`).join(', ') : `the default question (“${settings.get().defaultQuestion}”)`}.`));
    return true;
  }
  return false;
}

module.exports = { command, handle, handleModal, handleComponent };
