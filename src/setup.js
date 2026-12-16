// /setup — configure everything from Discord (Manage Server only). Mirrors Settings on the dashboard:
// both write through src/settings.js and src/types.js, so a change in one shows up in the other immediately.
const {
  SlashCommandBuilder, PermissionFlagsBits: P, ChannelType, MessageFlags, EmbedBuilder,
  ModalBuilder, ActionRowBuilder, TextInputBuilder, TextInputStyle,
} = require('discord.js');
const cfg = require('./config');
const settings = require('./settings');
const types = require('./types');
const { getTypes, getType, q } = require('./db');

const NONE = /^(none|-|clear|remove)$/i;
const styleChoices = types.STYLES.map((s) => ({ name: { Primary: 'Blurple', Secondary: 'Grey', Success: 'Green', Danger: 'Red' }[s], value: s }));
const resettable = Object.entries(settings.DEFS).map(([k, d]) => ({ name: d.label.slice(0, 100), value: k }));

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
  .addSubcommand((s) => s.setName('panel').setDescription('Post a ticket panel')
    .addChannelOption((o) => o.setName('channel').setDescription('Channel (default: this one)').addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement))
    .addStringOption((o) => o.setName('title').setDescription('Panel title (default from /setup messages)').setMaxLength(256))
    .addStringOption((o) => o.setName('description').setDescription('Panel text (default from /setup messages)').setMaxLength(1000)))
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
  if (!q.listPanels.all().length) todo.push('Post a panel: `/setup panel`');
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
      { name: 'Panel', value: `**${s.panelTitle}**\n${s.panelDescription}`.slice(0, 1024) },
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
      case 'panel': {
        if (!getTypes().some((t) => t.enabled)) return fail(i, 'Create (or enable) a ticket type first: `/setup type add`.');
        const channel = o.getChannel('channel') || i.channel;
        try {
          await ctx.postPanel(channel.id, o.getString('title'), o.getString('description'));
        } catch (err) { return fail(i, `Couldn't post in ${channel}: ${err.message}`); }
        return ok(i, `Panel posted in ${channel}. It updates by itself when you change ticket types or settings.`);
      }
    }
    return undefined;
  }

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
    const hint = getTypes().length === 1 && !q.listPanels.all().length ? '\nNext: `/setup type form` to set its questions, then `/setup panel` to post the panel.' : '';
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

module.exports = { command, handle, handleModal };
