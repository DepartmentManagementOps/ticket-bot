const {
  Client, GatewayIntentBits, Partials, Events, ChannelType, PermissionFlagsBits, MessageFlags, ActivityType,
  ActionRowBuilder, ButtonBuilder, ButtonStyle, StringSelectMenuBuilder, StringSelectMenuOptionBuilder, ModalBuilder, TextInputBuilder, TextInputStyle,
  EmbedBuilder, SlashCommandBuilder, AttachmentBuilder,
} = require('discord.js');
const cfg = require('./config');
const bus = require('./bus');
const access = require('./access');
const settings = require('./settings');
const setup = require('./setup');
const panels = require('./panels');
const { q, addMessage, prep, getTypes, getType, PRIORITIES } = require('./db');
const { renderTranscript } = require('./transcript');

const P = PermissionFlagsBits;
const S = () => settings.get();
const COLOR_OF = () => parseInt(S().embedColor.slice(1), 16);
const RED = 0xb0483a;
const STYLES = { Primary: ButtonStyle.Primary, Secondary: ButtonStyle.Secondary, Success: ButtonStyle.Success, Danger: ButtonStyle.Danger };
const PRIORITY_ICON = { low: '⚪', normal: '🟢', high: '🟠', urgent: '🔴' };

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent, // privileged: enable in the developer portal
  ],
  // Partials let edits/deletes of messages sent before the bot started still reach us.
  partials: [Partials.Message, Partials.Channel],
});

// channelId -> { id, userId, typeId } for open tickets. Keeps message logging off the DB hot path.
const openByChannel = new Map();

const slug = (s) => String(s || 'ticket').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 20) || 'ticket';
const channelName = (type, id) => `${slug(type?.name)}-${String(id).padStart(4, '0')}`;
const transcriptUrl = (id) => `${cfg.baseUrl}/#/t/${id}`;
const displayName = (u) => u.globalName || u.username;
const guild = () => client.guilds.cache.get(cfg.guildId);
// Brand shown on embeds, transcripts and the dashboard: the setting, else the server's name.
const brandName = () => S().brandName || guild()?.name || 'Tickets';
const rid = (prefix, id) => `${prefix}-${id}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

function emit(type, ticketId, extra = {}) {
  const ticket = q.getTicket.get(ticketId);
  if (ticket) bus.emit('event', { type, ownerId: ticket.user_id, typeId: ticket.type_id, ticket, ...extra });
}

function logSystem(ticketId, content) {
  const row = {
    id: rid('sys', ticketId), ticket_id: ticketId, author_id: null, author_name: 'System', author_avatar: null,
    content, attachments: '[]', is_staff: 1, via_web: 0, created_at: Date.now(),
  };
  addMessage(row);
  emit('message.created', ticketId, { message: row });
}

const notice = (text, color = COLOR_OF()) => ({ embeds: [new EmbedBuilder().setColor(color).setDescription(text)] });
async function channelOf(ticket) {
  return ticket?.channel_id ? client.channels.fetch(ticket.channel_id).catch(() => null) : null;
}

let presenceTimer;
function updatePresence() {
  clearTimeout(presenceTimer);
  presenceTimer = setTimeout(() => {
    const n = openByChannel.size;
    client.user?.setActivity(`${n} open ticket${n === 1 ? '' : 's'}`, { type: ActivityType.Watching });
  }, 2000);
}

// ---------- Access ----------
const memberAccess = (member) => access.fromMember(member, P.ManageGuild);
const canHandle = (member, ticket) => access.canHandle(memberAccess(member), { type_id: ticket.typeId ?? ticket.type_id });

const accessCache = new Map(); // userId -> { v, exp }
async function getAccess(userId) {
  const hit = accessCache.get(userId);
  if (hit && hit.exp > Date.now()) return hit.v;
  const g = guild();
  if (!g) return access.NONE; // bot not ready yet: don't cache
  let v = access.NONE;
  try {
    v = memberAccess(await g.members.fetch({ user: userId, force: true }));
  } catch { /* not in guild */ }
  accessCache.set(userId, { v, exp: Date.now() + 60_000 });
  return v;
}

// Roles that get access to a ticket channel of this type. Head staff (if set) always included.
function rolesForType(type) {
  const g = guild();
  const ids = new Set([...(type?.role_ids || []), S().staffRoleId].filter(Boolean));
  return [...ids].filter((id) => g.roles.cache.has(id));
}
// Roles pinged on a new ticket: the type's roles, else head staff, else nobody.
function pingRolesFor(type) {
  const g = guild();
  const roles = (type?.role_ids || []).filter((r) => g.roles.cache.has(r));
  if (roles.length) return roles;
  const staff = S().staffRoleId;
  return staff && g.roles.cache.has(staff) ? [staff] : [];
}
// Category for new/transferred ticket channels: the type's own, else the default, else none.
const categoryFor = (type, g = guild()) => [type?.category_id, S().categoryId].find((cid) => cid && g.channels.cache.has(cid)) || null;

// ---------- Panels ----------
// panel: a (parsed) panels row, or {} for a default panel with every enabled type as buttons.
function buildPanel(panel = {}) {
  const p = { mode: 'buttons', show_list: true, type_ids: null, ...panel };
  const list = panels.typesOf(p);
  const lines = list.map((t) => `${t.emoji ? `${t.emoji} ` : ''}**${t.name}**${t.description ? ` — ${t.description}` : ''}`);
  const body = [p.description || S().panelDescription];
  if (!list.length) body.push('', '*Tickets are currently closed.*');
  else if (p.show_list) body.push('', ...lines);
  const embed = new EmbedBuilder()
    .setColor(p.color ? parseInt(p.color.slice(1), 16) : COLOR_OF())
    .setTitle((p.title || S().panelTitle).slice(0, 256))
    .setDescription(body.join('\n').slice(0, 4096));
  if (p.footer) embed.setFooter({ text: p.footer.slice(0, 2048) });

  const rows = [];
  if (list.length && p.mode === 'select') {
    const menu = new StringSelectMenuBuilder().setCustomId('ticket:select')
      .setPlaceholder((p.placeholder || 'Select a ticket type').slice(0, 150))
      .addOptions(list.map((t) => {
        const o = new StringSelectMenuOptionBuilder().setLabel(t.name.slice(0, 100)).setValue(String(t.id));
        if (t.description) o.setDescription(t.description.slice(0, 100));
        if (t.emoji) o.setEmoji(t.emoji);
        return o;
      }));
    rows.push(new ActionRowBuilder().addComponents(menu));
  } else {
    for (let i = 0; i < list.length; i += 5) {
      rows.push(new ActionRowBuilder().addComponents(list.slice(i, i + 5).map((t) => {
        const btn = new ButtonBuilder().setCustomId(`ticket:open:${t.id}`).setLabel(t.name.slice(0, 80)).setStyle(STYLES[t.style] || ButtonStyle.Primary);
        if (t.emoji) btn.setEmoji(t.emoji);
        return btn;
      })));
    }
  }
  return { embeds: [embed], components: rows };
}

// Post a panel. `data` is already validated (see src/panels.js); {} posts a default panel with every type.
async function postPanel(channelId, data = {}) {
  const channel = await client.channels.fetch(channelId);
  const row = { title: null, description: null, mode: 'buttons', type_ids: null, placeholder: null, color: null, footer: null, show_list: 1, ...data };
  const msg = await channel.send(buildPanel(panels.parse(row)));
  q.insertPanel.run({ ...row, message_id: msg.id, channel_id: channelId, created_at: Date.now() });
  return listPanels().find((x) => x.message_id === msg.id);
}

// Change a posted panel's look/types and re-render it in place.
async function updatePanel(messageId, data) {
  const cur = q.getPanel.get(messageId);
  if (!cur) return null;
  q.updatePanel.run({ ...data, message_id: messageId });
  const channel = await client.channels.fetch(cur.channel_id);
  const msg = await channel.messages.fetch(messageId);
  await msg.edit(buildPanel(panels.parse(q.getPanel.get(messageId))));
  return listPanels().find((x) => x.message_id === messageId);
}

async function deletePanel(messageId) {
  const p = q.getPanel.get(messageId);
  q.deletePanel.run(messageId);
  if (!p) return;
  const channel = await client.channels.fetch(p.channel_id).catch(() => null);
  await channel?.messages.delete(messageId).catch(() => {});
}

// Re-render every posted panel (called after ticket types or settings change).
async function refreshPanels() {
  const errors = [];
  for (const p of q.listPanels.all()) {
    try {
      const channel = await client.channels.fetch(p.channel_id);
      const msg = await channel.messages.fetch(p.message_id);
      await msg.edit(buildPanel(panels.parse(p)));
    } catch (err) {
      if ([10003, 10008].includes(err.code)) q.deletePanel.run(p.message_id); // channel/message gone
      else errors.push(err.message);
    }
  }
  if (errors.length) throw new Error(errors[0]);
}

function listPanels() {
  const g = guild();
  return q.listPanels.all().map(panels.parse).map((p) => ({
    ...p, channel_name: g?.channels.cache.get(p.channel_id)?.name || 'deleted-channel', types: panels.typesOf(p).map((t) => t.id),
  }));
}

// Data for the dashboard's settings pickers.
function guildMeta() {
  const g = guild();
  if (!g) return { roles: [], categories: [], channels: [], staffRoleId: S().staffRoleId, ready: false };
  const me = g.members.me;
  return {
    ready: true,
    guildName: g.name,
    roles: g.roles.cache
      .filter((r) => r.id !== g.id && !r.managed)
      .sort((a, b) => b.position - a.position)
      .map((r) => ({ id: r.id, name: r.name, color: r.hexColor })),
    categories: g.channels.cache
      .filter((c) => c.type === ChannelType.GuildCategory)
      .sort((a, b) => a.position - b.position)
      .map((c) => ({ id: c.id, name: c.name })),
    channels: g.channels.cache
      .filter((c) => (c.type === ChannelType.GuildText || c.type === ChannelType.GuildAnnouncement) && c.permissionsFor(me)?.has([P.ViewChannel, P.SendMessages]))
      .sort((a, b) => a.rawPosition - b.rawPosition)
      .map((c) => ({ id: c.id, name: c.name })),
    staffRoleId: S().staffRoleId,
  };
}

// Look up a user for the blacklist form.
async function lookupUser(userId) {
  const u = await client.users.fetch(userId).catch(() => null);
  return u ? { id: u.id, name: displayName(u), avatar: u.displayAvatarURL({ size: 64 }) } : null;
}

// ---------- Slash commands ----------
const priorityChoices = PRIORITIES.map((p) => ({ name: `${PRIORITY_ICON[p]} ${p[0].toUpperCase()}${p.slice(1)}`, value: p }));
const commands = [
  new SlashCommandBuilder().setName('panel').setDescription('Post the ticket panel in this channel')
    .setDefaultMemberPermissions(P.ManageGuild),
  new SlashCommandBuilder().setName('close').setDescription('Close this ticket')
    .addStringOption((o) => o.setName('reason').setDescription('Why is it being closed?').setMaxLength(500)),
  new SlashCommandBuilder().setName('claim').setDescription('Claim this ticket'),
  new SlashCommandBuilder().setName('unclaim').setDescription('Release your claim so someone else can take this ticket'),
  new SlashCommandBuilder().setName('add').setDescription('Add a user to this ticket')
    .addUserOption((o) => o.setName('user').setDescription('User to add').setRequired(true)),
  new SlashCommandBuilder().setName('remove').setDescription('Remove a user from this ticket')
    .addUserOption((o) => o.setName('user').setDescription('User to remove').setRequired(true)),
  new SlashCommandBuilder().setName('priority').setDescription('Set this ticket\'s priority')
    .addStringOption((o) => o.setName('level').setDescription('Priority').setRequired(true).addChoices(...priorityChoices)),
  new SlashCommandBuilder().setName('rename').setDescription('Change this ticket\'s subject')
    .addStringOption((o) => o.setName('subject').setDescription('New subject').setRequired(true).setMaxLength(100)),
  new SlashCommandBuilder().setName('transfer').setDescription('Move this ticket to another ticket type (and its team)')
    .addStringOption((o) => o.setName('type').setDescription('Ticket type').setRequired(true).setAutocomplete(true)),
  new SlashCommandBuilder().setName('snippet').setDescription('Send a saved reply in this ticket')
    .addStringOption((o) => o.setName('name').setDescription('Saved reply').setRequired(true).setAutocomplete(true)),
  new SlashCommandBuilder().setName('note').setDescription('Add an internal note (only staff see it, on the dashboard)')
    .addStringOption((o) => o.setName('text').setDescription('Note').setRequired(true).setMaxLength(2000)),
  new SlashCommandBuilder().setName('blacklist').setDescription('Stop a user from opening tickets')
    .setDefaultMemberPermissions(P.ManageGuild)
    .addSubcommand((s) => s.setName('add').setDescription('Block a user')
      .addUserOption((o) => o.setName('user').setDescription('User').setRequired(true))
      .addStringOption((o) => o.setName('reason').setDescription('Reason').setMaxLength(200)))
    .addSubcommand((s) => s.setName('remove').setDescription('Unblock a user')
      .addUserOption((o) => o.setName('user').setDescription('User').setRequired(true)))
    .addSubcommand((s) => s.setName('check').setDescription('Is this user blocked?')
      .addUserOption((o) => o.setName('user').setDescription('User').setRequired(true))),
  new SlashCommandBuilder().setName('ticketstats').setDescription('Ticket numbers for the last 7 days'),
  setup.command,
].map((c) => c.toJSON());

// Ticket types or settings changed (dashboard or /setup): re-render posted panels once things settle.
let panelTimer;
bus.on('config', () => {
  clearTimeout(panelTimer);
  panelTimer = setTimeout(() => {
    if (client.isReady()) refreshPanels().catch((err) => console.error('Panel refresh failed:', err.message));
  }, 1500);
});

client.once(Events.ClientReady, async (c) => {
  const g = await c.guilds.fetch(cfg.guildId);
  await g.commands.set(commands);

  // Load open tickets; close any whose channel was deleted while the bot was offline.
  for (const t of q.openTickets.all(cfg.guildId)) {
    if (t.channel_id && g.channels.cache.has(t.channel_id)) {
      openByChannel.set(t.channel_id, { id: t.id, userId: t.user_id, typeId: t.type_id });
    } else {
      q.close.run({ id: t.id, closed_at: Date.now(), closed_by: 'System', closed_by_id: null, close_reason: 'Channel missing' });
    }
  }
  refreshPanels().catch((err) => console.error('Panel refresh failed:', err.message));
  updatePresence();
  // The sweep checks the inactivity setting each run, so turning it on/off needs no restart.
  setInterval(() => sweepInactive().catch((e) => console.error('Inactivity sweep failed:', e.message)), 10 * 60_000).unref();
  sweepInactive().catch(() => {});
  const n = getTypes().length;
  console.log(`Bot ready as ${c.user.tag} — ${openByChannel.size} open tickets, ${n} ticket types`);
  if (!n) console.log('No ticket types yet: create them on the dashboard (Settings) or with /setup type add in Discord.');
});

// ---------- Ticket form ----------
const questionsFor = (type) => (type.questions?.length ? type.questions : [{ label: S().defaultQuestion, style: 'paragraph', required: true, placeholder: '' }]).slice(0, 4);

function buildModal(type) {
  const modal = new ModalBuilder().setCustomId(`ticket:modal:${type.id}`).setTitle(`Open ticket: ${type.name}`.slice(0, 45));
  const rows = [
    new TextInputBuilder().setCustomId('subject').setLabel('Subject').setStyle(TextInputStyle.Short).setMaxLength(100).setRequired(true),
    ...questionsFor(type).map((qq, i) => {
      const input = new TextInputBuilder().setCustomId(`q${i}`).setLabel(String(qq.label).slice(0, 45))
        .setStyle(qq.style === 'short' ? TextInputStyle.Short : TextInputStyle.Paragraph)
        .setMaxLength(qq.style === 'short' ? 200 : 1500).setRequired(qq.required !== false);
      if (qq.placeholder) input.setPlaceholder(String(qq.placeholder).slice(0, 100));
      return input;
    }),
  ];
  return modal.addComponents(rows.map((r) => new ActionRowBuilder().addComponents(r)));
}

// Why this user can't open a ticket right now, or null.
function openBlocker(userId, guildId) {
  const bl = q.getBlacklist.get(userId);
  if (bl) return `You can't open tickets${bl.reason ? `: ${bl.reason}` : '.'}`;
  const max = S().maxOpen;
  if (q.countOpenByUser.get(guildId, userId).n >= max) {
    return max === 1 ? 'You already have an open ticket.' : `You already have ${max} open tickets.`;
  }
  return null;
}

// ---------- Ticket actions ----------
async function createTicket(interaction, type, subject, answers) {
  const user = interaction.user;
  const g = interaction.guild;

  const blocked = openBlocker(user.id, g.id);
  if (blocked) return interaction.reply({ content: blocked, flags: MessageFlags.Ephemeral });
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  const now = Date.now();
  const id = Number(q.insertTicket.run({
    guild_id: g.id, user_id: user.id, user_name: displayName(user), user_avatar: user.displayAvatarURL({ size: 64 }),
    subject, type_id: type.id, type_name: type.name, answers: JSON.stringify(answers), created_at: now,
  }).lastInsertRowid);

  const allow = [P.ViewChannel, P.SendMessages, P.ReadMessageHistory, P.AttachFiles, P.EmbedLinks];
  const roleIds = rolesForType(type);
  const parentId = categoryFor(type, g);

  let channel;
  try {
    channel = await g.channels.create({
      name: channelName(type, id),
      type: ChannelType.GuildText,
      parent: parentId || undefined,
      topic: `${type.name} ticket #${id} · ${user.username} · ${subject}`.slice(0, 1024),
      permissionOverwrites: [
        { id: g.roles.everyone.id, deny: [P.ViewChannel] },
        { id: user.id, allow },
        ...roleIds.map((r) => ({ id: r, allow })),
        { id: client.user.id, allow: [...allow, P.ManageChannels] },
      ],
    });
  } catch (err) {
    q.deleteTicket.run(id);
    console.error('Channel create failed:', err.message);
    return interaction.editReply('Could not create your ticket channel. Please tell a staff member.');
  }

  q.setChannel.run(channel.id, id);
  openByChannel.set(channel.id, { id, userId: user.id, typeId: type.id });
  updatePresence();

  // Store the form answers as the opening message so they appear in the transcript.
  const body = answers.length === 1 ? answers[0].a : answers.map((x) => `**${x.q}**\n${x.a || '—'}`).join('\n\n');
  const first = {
    id: `open-${id}`, ticket_id: id, author_id: user.id, author_name: displayName(user),
    author_avatar: user.displayAvatarURL({ size: 64 }), content: `**${subject}**\n${body}`,
    attachments: '[]', is_staff: 0, via_web: 0, created_at: now,
  };
  addMessage(first);

  const pingRoles = pingRolesFor(type);
  const history = q.userHistory.get(g.id, user.id);
  const embed = new EmbedBuilder()
    .setColor(COLOR_OF())
    .setAuthor({ name: `${type.emoji ? `${type.emoji} ` : ''}${type.name} · File № ${String(id).padStart(4, '0')}` })
    .setTitle(subject.slice(0, 256))
    .setFooter({ text: `${S().welcomeMessage ? `${S().welcomeMessage} · ` : ''}${history.total - 1} earlier ticket(s) from this user` })
    .setTimestamp();
  if (answers.length === 1) embed.setDescription(answers[0].a.slice(0, 4000));
  else embed.addFields(answers.map((x) => ({ name: x.q.slice(0, 256), value: (x.a || '—').slice(0, 1024) })));

  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('ticket:claim').setLabel('Claim').setEmoji('🙋').setStyle(ButtonStyle.Primary),
    new ButtonBuilder().setCustomId('ticket:close').setLabel('Close').setEmoji('🔒').setStyle(ButtonStyle.Danger),
    new ButtonBuilder().setLabel('Open on dashboard').setStyle(ButtonStyle.Link).setURL(transcriptUrl(id)),
  );
  await channel.send({
    content: [`${user}`, ...pingRoles.map((r) => `<@&${r}>`)].join(' '),
    embeds: [embed], components: [row],
    allowedMentions: { users: [user.id], roles: pingRoles },
  });

  emit('ticket.created', id, { message: first });
  return interaction.editReply(`Your ticket is open: ${channel}`);
}

async function claimTicket(ticketId, staff, { force = false } = {}) {
  const before = q.getTicket.get(ticketId);
  const res = q.claim.run({ id: ticketId, claimed_by: staff.id, claimed_by_name: staff.name, at: Date.now(), force: force ? 1 : 0 });
  if (!res.changes) return false;
  const taken = force && before?.claimed_by && before.claimed_by !== staff.id;
  logSystem(ticketId, taken ? `${staff.name} took over from ${before.claimed_by_name}` : `Claimed by ${staff.name}`);
  emit('ticket.updated', ticketId);
  const channel = await channelOf(before);
  channel?.send(notice(`🙋 **${staff.name}** ${taken ? 'took over' : 'claimed'} this ticket.`)).catch(() => {});
  return true;
}

async function unclaimTicket(ticketId, staff) {
  const t = q.getTicket.get(ticketId);
  if (!q.unclaim.run(ticketId).changes) return false;
  logSystem(ticketId, `${staff.name} released the claim${t.claimed_by !== staff.id ? ` (was ${t.claimed_by_name})` : ''}`);
  emit('ticket.updated', ticketId);
  (await channelOf(t))?.send(notice(`↩️ **${staff.name}** released this ticket. Anyone on the team can pick it up.`)).catch(() => {});
  return true;
}

async function setPriority(ticketId, staff, priority) {
  if (!PRIORITIES.includes(priority)) return false;
  const t = q.getTicket.get(ticketId);
  if (!t || t.priority === priority) return !!t;
  if (!q.setPriority.run(priority, ticketId).changes) return false;
  logSystem(ticketId, `${staff.name} set priority to ${priority}`);
  emit('ticket.updated', ticketId);
  return true;
}

async function renameTicket(ticketId, staff, subject) {
  const t = q.getTicket.get(ticketId);
  if (!t) return false;
  q.setSubject.run(subject, ticketId);
  logSystem(ticketId, `${staff.name} renamed the ticket to "${subject}"`);
  emit('ticket.updated', ticketId);
  const channel = await channelOf(t);
  channel?.setTopic(`${t.type_name || 'Ticket'} ticket #${t.id} · ${t.user_name} · ${subject}`.slice(0, 1024)).catch(() => {});
  return true;
}

// Move a ticket to another type: swap role access, rename the channel, move category, ping the new team.
async function transferTicket(ticketId, staff, typeId) {
  const t = q.getTicket.get(ticketId);
  const type = getType(typeId);
  if (!t || t.status !== 'open' || !type) return false;
  if (t.type_id === type.id) return true;
  const g = guild();
  const channel = await channelOf(t);
  if (channel) {
    const oldRoles = rolesForType(getType(t.type_id));
    const newRoles = rolesForType(type);
    const allow = { ViewChannel: true, SendMessages: true, ReadMessageHistory: true, AttachFiles: true, EmbedLinks: true };
    for (const r of oldRoles) if (!newRoles.includes(r)) await channel.permissionOverwrites.delete(r).catch(() => {});
    for (const r of newRoles) await channel.permissionOverwrites.edit(r, allow).catch(() => {});
    const parentId = categoryFor(type, g);
    await channel.edit({ name: channelName(type, t.id), ...(parentId && parentId !== channel.parentId ? { parent: parentId, lockPermissions: false } : {}) }).catch(() => {});
  }
  q.setType.run({ id: ticketId, type_id: type.id, type_name: type.name });
  q.unclaim.run(ticketId);
  const entry = channel && openByChannel.get(channel.id);
  if (entry) entry.typeId = type.id;
  logSystem(ticketId, `${staff.name} transferred the ticket to ${type.name}`);
  emit('ticket.updated', ticketId, { prevTypeId: t.type_id });
  if (channel) {
    const ping = pingRolesFor(type);
    channel.send({
      content: ping.map((r) => `<@&${r}>`).join(' '),
      ...notice(`🔀 **${staff.name}** moved this ticket to **${type.emoji ? `${type.emoji} ` : ''}${type.name}**.`),
      allowedMentions: { roles: ping },
    }).catch(() => {});
  }
  return true;
}

async function closeTicket(ticketId, closer, reason = null) {
  const t = q.getTicket.get(ticketId);
  if (!t || t.status !== 'open') return false;
  q.close.run({ id: ticketId, closed_at: Date.now(), closed_by: closer.name, closed_by_id: closer.id || null, close_reason: reason });
  openByChannel.delete(t.channel_id);
  updatePresence();
  logSystem(ticketId, `Closed by ${closer.name}${reason ? ` — ${reason}` : ''}`);
  emit('ticket.updated', ticketId);

  const closed = q.getTicket.get(ticketId);
  const summary = new EmbedBuilder()
    .setColor(RED)
    .setAuthor({ name: brandName() })
    .setTitle(`Ticket #${ticketId} closed`)
    .addFields(
      { name: 'Subject', value: (t.subject || '—').slice(0, 1024) },
      { name: 'Type', value: t.type_name || '—', inline: true },
      { name: 'Opened by', value: `<@${t.user_id}>`, inline: true },
      { name: 'Closed by', value: closer.name, inline: true },
      { name: 'Claimed by', value: t.claimed_by_name || '—', inline: true },
      { name: 'Messages', value: String(closed.message_count), inline: true },
      { name: 'Priority', value: `${PRIORITY_ICON[t.priority] || ''} ${t.priority || 'normal'}`, inline: true },
      { name: 'Reason', value: (reason || '—').slice(0, 1024) },
    )
    .setDescription(`[View transcript](${transcriptUrl(ticketId)})`)
    .setTimestamp();

  const { closeDelaySeconds: delay, logChannelId, ratings, dmOnClose } = S();
  const channel = await channelOf(t);
  if (channel) {
    if (delay) await channel.send(notice(`🔒 Closing this ticket in ${delay} second${delay === 1 ? '' : 's'}…`, RED)).catch(() => {});
    setTimeout(() => channel.delete(`Ticket #${ticketId} closed`).catch(() => {}), delay * 1000);
  }
  if (logChannelId) {
    const log = await client.channels.fetch(logChannelId).catch(() => null);
    if (log) {
      const html = renderTranscript(closed, q.messages.all(ticketId), { includeNotes: true, brand: brandName() });
      const file = new AttachmentBuilder(Buffer.from(html, 'utf8'), { name: `ticket-${String(ticketId).padStart(4, '0')}.html` });
      log.send({ embeds: [summary], files: [file] }).catch((e) => console.error('Log post failed:', e.message));
    }
  }

  // DM the opener (DMs may be closed). Offer a rating unless they closed it as staff.
  if (!dmOnClose && !ratings) return true;
  const dm = { embeds: dmOnClose ? [summary] : [] };
  if (ratings) {
    dm.content = 'How did we do? Your rating helps the team improve.';
    dm.components = [new ActionRowBuilder().addComponents([1, 2, 3, 4, 5].map((n) =>
      new ButtonBuilder().setCustomId(`ticket:rate:${ticketId}:${n}`).setLabel('★'.repeat(n)).setStyle(n >= 4 ? ButtonStyle.Success : ButtonStyle.Secondary)))];
  }
  client.users.send(t.user_id, dm).catch(() => {});
  return true;
}

function markFirstResponse(ticketId, authorId, at) {
  const t = q.getTicket.get(ticketId);
  if (t && !t.first_response_at && authorId !== t.user_id) q.setFirstResponse.run(at, ticketId);
}

async function sendFromWeb(ticketId, staff, content) {
  const t = q.getTicket.get(ticketId);
  if (!t || t.status !== 'open') throw new Error('Ticket is not open');
  const channel = await client.channels.fetch(t.channel_id);
  const msg = await channel.send({
    embeds: [new EmbedBuilder().setColor(COLOR_OF()).setAuthor({ name: staff.name, iconURL: staff.avatar }).setDescription(content.slice(0, 4096))],
    allowedMentions: { parse: [] },
  });
  const row = {
    id: msg.id, ticket_id: ticketId, author_id: staff.id, author_name: staff.name, author_avatar: staff.avatar,
    content, attachments: '[]', is_staff: 1, via_web: 1, created_at: msg.createdTimestamp,
  };
  addMessage(row);
  markFirstResponse(ticketId, staff.id, row.created_at);
  emit('message.created', ticketId, { message: row });
  return row;
}

// Internal note: stored and shown to staff on the dashboard, never posted in Discord.
function addNote(ticketId, staff, content) {
  const row = {
    id: rid('note', ticketId), ticket_id: ticketId, author_id: staff.id, author_name: staff.name, author_avatar: staff.avatar || null,
    content, attachments: '[]', is_staff: 1, via_web: 1, is_note: 1, created_at: Date.now(),
  };
  addMessage(row);
  emit('message.created', ticketId, { message: row, staffOnly: true });
  return row;
}

// ---------- Inactivity ----------
async function sweepInactive() {
  const { autoCloseHours, autoCloseGraceHours } = S();
  if (!autoCloseHours) return;
  const now = Date.now();
  const idleMs = autoCloseHours * 3600_000;
  const graceMs = autoCloseGraceHours * 3600_000;
  for (const t of q.staleCandidates.all(cfg.guildId, now - idleMs)) {
    if (!t.stale_warned_at) {
      q.setStaleWarned.run(now, t.id);
      logSystem(t.id, `No activity for ${autoCloseHours}h — auto-close warning sent`);
      const ch = await channelOf(t);
      ch?.send({
        content: `<@${t.user_id}>`,
        ...notice(`⏰ This ticket has been quiet for a while. It will close automatically in **${autoCloseGraceHours}h** unless someone replies.`, 0xc9a227),
        allowedMentions: { users: [t.user_id] },
      }).catch(() => {});
    } else if (now - t.stale_warned_at >= graceMs) {
      await closeTicket(t.id, { id: null, name: 'System' }, 'Closed for inactivity');
    }
  }
}

// ---------- Stats (for /ticketstats) ----------
function weekStats() {
  const since = Date.now() - 7 * 864e5;
  return prep(`
    SELECT
      COALESCE(SUM(created_at > @since), 0) AS opened,
      COALESCE(SUM(status = 'closed' AND closed_at > @since), 0) AS closed,
      COALESCE(SUM(status = 'open'), 0) AS open,
      AVG(CASE WHEN created_at > @since AND first_response_at IS NOT NULL THEN first_response_at - created_at END) AS frt,
      AVG(CASE WHEN rated_at > @since THEN rating END) AS rating
    FROM tickets WHERE guild_id = @g`).get({ g: cfg.guildId, since });
}
const fmtDur = (ms) => (ms == null ? '—' : ms < 3600_000 ? `${Math.round(ms / 60000)} min` : `${(ms / 3600_000).toFixed(1)} h`);

// ---------- Interaction routing ----------
const reasonModal = (ticketId) => new ModalBuilder().setCustomId(`ticket:closemodal:${ticketId}`).setTitle('Close ticket').addComponents(
  new ActionRowBuilder().addComponents(
    new TextInputBuilder().setCustomId('reason').setLabel('Reason (optional)').setStyle(TextInputStyle.Paragraph).setMaxLength(500).setRequired(false),
  ),
);

client.on(Events.InteractionCreate, async (i) => {
  try {
    const ticket = i.channelId ? openByChannel.get(i.channelId) : null;
    const me = i.user ? { id: i.user.id, name: displayName(i.user), avatar: i.user.displayAvatarURL({ size: 64 }) } : null;
    const eph = (content) => i.reply({ content, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
    const notTicket = () => eph('This is not an open ticket channel.');
    const staffOnly = () => eph('Only staff for this ticket type can do that.');
    // Default command permissions can be overridden per server, so check again here.
    const isAdmin = () => !!i.memberPermissions?.has(P.ManageGuild);

    // Autocomplete: ticket types for /transfer, saved replies for /snippet.
    if (i.isAutocomplete()) {
      const focused = String(i.options.getFocused() || '').toLowerCase();
      let list = [];
      if (i.commandName === 'setup' && i.options.getFocused(true).name === 'panel') {
        list = listPanels().map((p) => ({ name: `#${p.channel_name} — ${p.title || S().panelTitle}`.slice(0, 100), value: p.message_id }))
          .filter((x) => x.name.toLowerCase().includes(focused));
      } else if (i.commandName === 'transfer' || (i.commandName === 'setup' && i.options.getFocused(true).name === 'type')) {
        list = getTypes().filter((t) => t.name.toLowerCase().includes(focused)).map((t) => ({ name: `${t.emoji && !t.emoji.startsWith('<') ? `${t.emoji} ` : ''}${t.name}`.slice(0, 100), value: String(t.id) }));
      } else if (i.commandName === 'snippet') {
        list = q.listSnippets.all().filter((s) => s.name.toLowerCase().includes(focused)).map((s) => ({ name: s.name.slice(0, 100), value: String(s.id) }));
      }
      return i.respond(list.slice(0, 25)).catch(() => {});
    }

    if (i.isChatInputCommand()) {
      const needHandler = () => {
        if (!ticket) { notTicket(); return false; }
        if (!canHandle(i.member, ticket)) { staffOnly(); return false; }
        return true;
      };
      switch (i.commandName) {
        case 'setup':
          return setup.handle(i, setupCtx);
        case 'panel': {
          if (!isAdmin()) return eph('You need the Manage Server permission.');
          if (!getTypes().some((t) => t.enabled)) return eph('There are no enabled ticket types yet. Create one with `/setup type add` or on the dashboard first.');
          await postPanel(i.channelId);
          return eph('Panel posted. Edit ticket types on the dashboard and this panel updates automatically.');
        }
        case 'close': {
          if (!ticket) return notTicket();
          if (!canHandle(i.member, ticket) && i.user.id !== ticket.userId) return staffOnly();
          await eph('Closing…');
          return closeTicket(ticket.id, me, i.options.getString('reason'));
        }
        case 'claim': {
          if (!needHandler()) return;
          return eph((await claimTicket(ticket.id, me)) ? 'Claimed.' : 'Already claimed — use the dashboard to take over.');
        }
        case 'unclaim': {
          if (!needHandler()) return;
          return eph((await unclaimTicket(ticket.id, me)) ? 'Released.' : 'This ticket isn\'t claimed.');
        }
        case 'priority': {
          if (!needHandler()) return;
          const level = i.options.getString('level', true);
          await setPriority(ticket.id, me, level);
          return eph(`Priority set to ${PRIORITY_ICON[level]} ${level}.`);
        }
        case 'rename': {
          if (!needHandler()) return;
          const subject = i.options.getString('subject', true).trim();
          await renameTicket(ticket.id, me, subject);
          return eph('Renamed.');
        }
        case 'transfer': {
          if (!needHandler()) return;
          const type = getType(i.options.getString('type', true));
          if (!type) return eph('Unknown ticket type.');
          await i.deferReply({ flags: MessageFlags.Ephemeral });
          return i.editReply((await transferTicket(ticket.id, me, type.id)) ? `Moved to ${type.name}.` : 'Could not transfer.');
        }
        case 'snippet': {
          if (!needHandler()) return;
          const raw = i.options.getString('name', true);
          const s = q.getSnippet.get(Number(raw)) || q.snippetByName.get(raw);
          if (!s) return eph('No saved reply with that name.');
          const msg = await i.channel.send({ embeds: [new EmbedBuilder().setColor(COLOR_OF()).setAuthor({ name: me.name, iconURL: me.avatar }).setDescription(s.content.slice(0, 4096))], allowedMentions: { parse: [] } });
          const row = { id: msg.id, ticket_id: ticket.id, author_id: me.id, author_name: me.name, author_avatar: me.avatar, content: s.content, attachments: '[]', is_staff: 1, via_web: 0, created_at: msg.createdTimestamp };
          addMessage(row);
          markFirstResponse(ticket.id, me.id, row.created_at);
          emit('message.created', ticket.id, { message: row });
          return eph(`Sent "${s.name}".`);
        }
        case 'note': {
          if (!needHandler()) return;
          addNote(ticket.id, me, i.options.getString('text', true));
          return eph('Note saved. Staff can see it on the dashboard.');
        }
        case 'blacklist': {
          if (!isAdmin()) return eph('You need the Manage Server permission.');
          const user = i.options.getUser('user', true);
          const sub = i.options.getSubcommand();
          if (sub === 'add') {
            const reason = i.options.getString('reason');
            q.addBlacklist.run({ user_id: user.id, user_name: displayName(user), reason, added_by: me.name, created_at: Date.now() });
            return eph(`${user} can no longer open tickets.`);
          }
          if (sub === 'remove') return eph(q.removeBlacklist.run(user.id).changes ? `${user} can open tickets again.` : `${user} wasn't blocked.`);
          const bl = q.getBlacklist.get(user.id);
          return eph(bl ? `${user} is blocked${bl.reason ? `: ${bl.reason}` : ''} (by ${bl.added_by}).` : `${user} is not blocked.`);
        }
        case 'ticketstats': {
          const s = weekStats();
          return i.reply({
            flags: MessageFlags.Ephemeral,
            embeds: [new EmbedBuilder().setColor(COLOR_OF()).setTitle('Last 7 days').addFields(
              { name: 'Opened', value: String(s.opened), inline: true },
              { name: 'Closed', value: String(s.closed), inline: true },
              { name: 'Open now', value: String(s.open), inline: true },
              { name: 'Avg first response', value: fmtDur(s.frt), inline: true },
              { name: 'Avg rating', value: s.rating ? `${s.rating.toFixed(2)} ★` : '—', inline: true },
            ).setDescription(`[Full analytics](${cfg.baseUrl}/#/analytics)`)],
          });
        }
        case 'add':
        case 'remove': {
          if (!needHandler()) return;
          const user = i.options.getUser('user', true);
          if (i.commandName === 'add') {
            await i.channel.permissionOverwrites.edit(user.id, { ViewChannel: true, SendMessages: true, ReadMessageHistory: true, AttachFiles: true });
            logSystem(ticket.id, `${me.name} added ${displayName(user)}`);
          } else {
            await i.channel.permissionOverwrites.delete(user.id);
            logSystem(ticket.id, `${me.name} removed ${displayName(user)}`);
          }
          return i.reply({ content: `${i.commandName === 'add' ? 'Added' : 'Removed'} ${user}.`, allowedMentions: { parse: [] } });
        }
      }
    }

    const setupCtx = { guild, brandName, color: COLOR_OF, postPanel, updatePanel, deletePanel, listPanels };

    if (i.isStringSelectMenu()) {
      if (i.customId === 'ticket:select') {
        // Put the dropdown back to its placeholder so the same option can be picked again later.
        const reset = () => {
          const p = q.getPanel.get(i.message.id);
          if (p) i.message.edit(buildPanel(panels.parse(p))).catch(() => {});
        };
        const type = getType(i.values[0]);
        if (!type || !type.enabled) { await eph('This ticket type is no longer available.'); return reset(); }
        const blocked = openBlocker(i.user.id, i.guildId);
        if (blocked) { await eph(blocked); return reset(); }
        await i.showModal(buildModal(type));
        return reset();
      }
      if (await setup.handleComponent(i, setupCtx)) return;
    }

    if (i.isButton()) {
      if (i.customId.startsWith('ticket:open')) {
        // 'ticket:open' (old v1 panels) falls back to the first enabled type.
        const typeId = i.customId.split(':')[2];
        const type = typeId ? getType(typeId) : getTypes().find((t) => t.enabled);
        if (!type || !type.enabled) return eph('This ticket type is no longer available.');
        const blocked = openBlocker(i.user.id, i.guildId);
        if (blocked) return eph(blocked);
        return i.showModal(buildModal(type));
      }
      if (i.customId === 'ticket:claim') {
        if (!ticket) return notTicket();
        if (!canHandle(i.member, ticket)) return staffOnly();
        return eph((await claimTicket(ticket.id, me)) ? 'Claimed.' : 'Already claimed.');
      }
      if (i.customId === 'ticket:close') {
        if (!ticket) return notTicket();
        if (!canHandle(i.member, ticket) && i.user.id !== ticket.userId) return staffOnly();
        return i.showModal(reasonModal(ticket.id));
      }
      if (i.customId.startsWith('ticket:rate:')) {
        const [, , tid, n] = i.customId.split(':');
        const stars = Math.min(5, Math.max(1, Number(n)));
        const ok = q.rate.run(stars, Date.now(), Number(tid), i.user.id).changes > 0;
        if (ok) {
          emit('ticket.updated', Number(tid));
          return i.update({ content: `Thanks! You rated this ticket ${'★'.repeat(stars)}${'☆'.repeat(5 - stars)}.`, components: [] });
        }
        return i.update({ content: 'This ticket has already been rated.', components: [] });
      }
    }

    if (i.isModalSubmit()) {
      if (await setup.handleModal(i, setupCtx)) return;
      if (i.customId.startsWith('ticket:modal:')) {
        const type = getType(i.customId.split(':')[2]);
        if (!type || !type.enabled) return eph('This ticket type is no longer available.');
        const answers = questionsFor(type).map((qq, idx) => ({ q: qq.label, a: (i.fields.getTextInputValue(`q${idx}`) || '').trim() }));
        return createTicket(i, type, i.fields.getTextInputValue('subject').trim(), answers);
      }
      if (i.customId.startsWith('ticket:closemodal:')) {
        if (!ticket) return notTicket();
        if (!canHandle(i.member, ticket) && i.user.id !== ticket.userId) return staffOnly();
        const reason = (i.fields.getTextInputValue('reason') || '').trim() || null;
        await eph('Closing…');
        return closeTicket(ticket.id, me, reason);
      }
    }
  } catch (err) {
    console.error('Interaction error:', err);
    const msg = { content: 'Something went wrong.', flags: MessageFlags.Ephemeral };
    if (i.deferred || i.replied) i.followUp(msg).catch(() => {}); else i.reply?.(msg).catch(() => {});
  }
});

// ---------- Message logging ----------
client.on(Events.MessageCreate, (msg) => {
  const ticket = openByChannel.get(msg.channelId);
  if (!ticket || msg.author.id === client.user.id || msg.system) return; // bot's own messages are logged explicitly
  const isStaff = msg.member && canHandle(msg.member, ticket) ? 1 : 0;
  const row = {
    id: msg.id, ticket_id: ticket.id, author_id: msg.author.id,
    author_name: msg.member?.displayName || displayName(msg.author),
    author_avatar: msg.author.displayAvatarURL({ size: 64 }),
    content: msg.content,
    attachments: JSON.stringify(msg.attachments.map((a) => ({ url: a.url, name: a.name, type: a.contentType, size: a.size }))),
    is_staff: isStaff, via_web: 0, created_at: msg.createdTimestamp,
  };
  if (addMessage(row)) {
    if (isStaff) markFirstResponse(ticket.id, msg.author.id, row.created_at);
    bus.emit('event', { type: 'message.created', ownerId: ticket.userId, typeId: ticket.typeId, ticketId: ticket.id, message: row });
  }
});

// Mirror edits and deletes into the transcript (the original text is replaced; deletions are kept, struck through).
client.on(Events.MessageUpdate, async (_old, msg) => {
  const ticket = openByChannel.get(msg.channelId);
  if (!ticket) return;
  if (msg.partial) msg = await msg.fetch().catch(() => null);
  if (!msg || msg.author?.id === client.user.id) return;
  const row = q.getMessage.get(msg.id);
  if (!row || row.content === msg.content) return;
  q.editMessage.run(msg.content, msg.editedTimestamp || Date.now(), msg.id);
  bus.emit('event', { type: 'message.updated', ownerId: ticket.userId, typeId: ticket.typeId, ticketId: ticket.id, message: q.getMessage.get(msg.id) });
});

client.on(Events.MessageDelete, (msg) => {
  const ticket = openByChannel.get(msg.channelId);
  if (!ticket || !q.getMessage.get(msg.id)) return;
  q.deleteMessage.run(msg.id);
  bus.emit('event', { type: 'message.updated', ownerId: ticket.userId, typeId: ticket.typeId, ticketId: ticket.id, message: q.getMessage.get(msg.id) });
});

// Channel deleted by hand → close the ticket.
client.on(Events.ChannelDelete, (ch) => {
  const ticket = openByChannel.get(ch.id);
  if (!ticket) return;
  openByChannel.delete(ch.id);
  updatePresence();
  q.close.run({ id: ticket.id, closed_at: Date.now(), closed_by: 'System', closed_by_id: null, close_reason: 'Channel deleted' });
  emit('ticket.updated', ticket.id);
});

client.on(Events.Error, (err) => console.error('Discord client error:', err.message));

module.exports = {
  client,
  status: { error: null }, // last Discord login error, shown on the dashboard
  start: () => client.login(cfg.token),
  isReady: () => client.isReady(),
  brandName, getAccess, claimTicket, unclaimTicket, closeTicket, sendFromWeb, addNote,
  setPriority, renameTicket, transferTicket, lookupUser,
  guildMeta, postPanel, updatePanel, deletePanel, refreshPanels, listPanels, buildPanel,
};
