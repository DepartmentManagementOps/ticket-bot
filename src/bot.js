const {
  Client, GatewayIntentBits, Events, ChannelType, PermissionFlagsBits, MessageFlags,
  ActionRowBuilder, ButtonBuilder, ButtonStyle, ModalBuilder, TextInputBuilder, TextInputStyle,
  EmbedBuilder, SlashCommandBuilder,
} = require('discord.js');
const cfg = require('./config');
const bus = require('./bus');
const access = require('./access');
const { q, addMessage, getTypes, getType } = require('./db');

const P = PermissionFlagsBits;
const COLOR = 0x5865f2;
const STYLES = { Primary: ButtonStyle.Primary, Secondary: ButtonStyle.Secondary, Success: ButtonStyle.Success, Danger: ButtonStyle.Danger };

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent, // privileged: enable in the developer portal
  ],
});

// channelId -> { id, userId, typeId } for open tickets. Keeps message logging off the DB hot path.
const openByChannel = new Map();

const slug = (s) => String(s || 'ticket').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 20) || 'ticket';
const channelName = (type, id) => `${slug(type?.name)}-${String(id).padStart(4, '0')}`;
const transcriptUrl = (id) => `${cfg.baseUrl}/#/t/${id}`;
const displayName = (u) => u.globalName || u.username;
const guild = () => client.guilds.cache.get(cfg.guildId);

function emit(type, ticketId, extra = {}) {
  const ticket = q.getTicket.get(ticketId);
  if (ticket) bus.emit('event', { type, ownerId: ticket.user_id, typeId: ticket.type_id, ticket, ...extra });
}

function logSystem(ticketId, content) {
  const row = {
    id: `sys-${ticketId}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    ticket_id: ticketId, author_id: null, author_name: 'System', author_avatar: null,
    content, attachments: '[]', is_staff: 1, via_web: 0, created_at: Date.now(),
  };
  addMessage(row);
  emit('message.created', ticketId, { message: row });
}

// ---------- Access ----------
const memberAccess = (member) => access.fromMember(member, P.ManageGuild);
const canHandle = (member, ticket) => access.canHandle(memberAccess(member), { type_id: ticket.typeId ?? ticket.type_id });

const accessCache = new Map(); // userId -> { v, exp }
async function getAccess(userId) {
  const hit = accessCache.get(userId);
  if (hit && hit.exp > Date.now()) return hit.v;
  let v = access.NONE;
  try {
    v = memberAccess(await guild().members.fetch({ user: userId, force: true }));
  } catch { /* not in guild */ }
  accessCache.set(userId, { v, exp: Date.now() + 60_000 });
  return v;
}

// Roles that get access to a ticket channel of this type. Head staff always included.
function rolesForType(type) {
  const g = guild();
  const ids = new Set([...(type?.role_ids || []), cfg.staffRoleId]);
  return [...ids].filter((id) => g.roles.cache.has(id));
}

// ---------- Panels ----------
function buildPanel({ title, description } = {}) {
  const types = getTypes().filter((t) => t.enabled).slice(0, 25);
  const lines = types.map((t) => `${t.emoji ? `${t.emoji} ` : ''}**${t.name}**${t.description ? ` — ${t.description}` : ''}`);
  const embed = new EmbedBuilder()
    .setColor(COLOR)
    .setTitle(title || 'Need help?')
    .setDescription([
      description || 'Pick the option that fits best and a private ticket will be opened with the right team.',
      '',
      ...(types.length ? lines : ['*Tickets are currently closed.*']),
    ].join('\n').slice(0, 4096));

  const rows = [];
  for (let i = 0; i < types.length; i += 5) {
    rows.push(new ActionRowBuilder().addComponents(types.slice(i, i + 5).map((t) => {
      const b = new ButtonBuilder().setCustomId(`ticket:open:${t.id}`).setLabel(t.name.slice(0, 80)).setStyle(STYLES[t.style] || ButtonStyle.Primary);
      if (t.emoji) b.setEmoji(t.emoji);
      return b;
    })));
  }
  return { embeds: [embed], components: rows };
}

async function postPanel(channelId, title, description) {
  const channel = await client.channels.fetch(channelId);
  const msg = await channel.send(buildPanel({ title, description }));
  q.insertPanel.run({ message_id: msg.id, channel_id: channelId, title: title || null, description: description || null });
  return { message_id: msg.id, channel_id: channelId, title, description };
}

async function deletePanel(messageId) {
  const p = q.listPanels.all().find((x) => x.message_id === messageId);
  q.deletePanel.run(messageId);
  if (!p) return;
  const channel = await client.channels.fetch(p.channel_id).catch(() => null);
  await channel?.messages.delete(messageId).catch(() => {});
}

// Re-render every posted panel (called after ticket types change).
async function refreshPanels() {
  const errors = [];
  for (const p of q.listPanels.all()) {
    try {
      const channel = await client.channels.fetch(p.channel_id);
      const msg = await channel.messages.fetch(p.message_id);
      await msg.edit(buildPanel(p));
    } catch (err) {
      if ([10003, 10008].includes(err.code)) q.deletePanel.run(p.message_id); // channel/message gone
      else errors.push(err.message);
    }
  }
  if (errors.length) throw new Error(errors[0]);
}

function listPanels() {
  const g = guild();
  return q.listPanels.all().map((p) => ({ ...p, channel_name: g?.channels.cache.get(p.channel_id)?.name || 'deleted-channel' }));
}

// Data for the dashboard's settings pickers.
function guildMeta() {
  const g = guild();
  const me = g.members.me;
  return {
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
    staffRoleId: cfg.staffRoleId,
  };
}

// ---------- Slash commands ----------
const commands = [
  new SlashCommandBuilder().setName('panel').setDescription('Post the ticket panel in this channel')
    .setDefaultMemberPermissions(P.ManageGuild),
  new SlashCommandBuilder().setName('close').setDescription('Close this ticket')
    .addStringOption((o) => o.setName('reason').setDescription('Why is it being closed?')),
  new SlashCommandBuilder().setName('claim').setDescription('Claim this ticket'),
  new SlashCommandBuilder().setName('add').setDescription('Add a user to this ticket')
    .addUserOption((o) => o.setName('user').setDescription('User to add').setRequired(true)),
  new SlashCommandBuilder().setName('remove').setDescription('Remove a user from this ticket')
    .addUserOption((o) => o.setName('user').setDescription('User to remove').setRequired(true)),
].map((c) => c.toJSON());

client.once(Events.ClientReady, async (c) => {
  const g = await c.guilds.fetch(cfg.guildId);
  await g.commands.set(commands);

  // Load open tickets; close any whose channel was deleted while the bot was offline.
  for (const t of q.openTickets.all(cfg.guildId)) {
    if (t.channel_id && g.channels.cache.has(t.channel_id)) {
      openByChannel.set(t.channel_id, { id: t.id, userId: t.user_id, typeId: t.type_id });
    } else {
      q.close.run({ id: t.id, closed_at: Date.now(), closed_by: 'System', close_reason: 'Channel missing' });
    }
  }
  refreshPanels().catch((err) => console.error('Panel refresh failed:', err.message));
  console.log(`Bot ready as ${c.user.tag} — ${openByChannel.size} open tickets, ${getTypes().length} ticket types`);
});

// ---------- Ticket actions ----------
async function createTicket(interaction, type, subject, details) {
  const user = interaction.user;
  const g = interaction.guild;

  if (q.countOpenByUser.get(g.id, user.id).n >= cfg.maxOpen) {
    return interaction.reply({ content: 'You already have an open ticket.', flags: MessageFlags.Ephemeral });
  }
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  const now = Date.now();
  const id = Number(q.insertTicket.run({
    guild_id: g.id, user_id: user.id, user_name: displayName(user), user_avatar: user.displayAvatarURL({ size: 64 }),
    subject, type_id: type.id, type_name: type.name, created_at: now,
  }).lastInsertRowid);

  const allow = [P.ViewChannel, P.SendMessages, P.ReadMessageHistory, P.AttachFiles, P.EmbedLinks];
  const roleIds = rolesForType(type);
  const parentId = [type.category_id, cfg.categoryId].find((cid) => cid && g.channels.cache.has(cid));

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
        ...roleIds.map((rid) => ({ id: rid, allow })),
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

  // Store the form answer as the opening message so it appears in the transcript.
  const first = {
    id: `open-${id}`, ticket_id: id, author_id: user.id, author_name: displayName(user),
    author_avatar: user.displayAvatarURL({ size: 64 }), content: `**${subject}**\n${details}`,
    attachments: '[]', is_staff: 0, via_web: 0, created_at: now,
  };
  addMessage(first);

  // Ping the type's own roles (falls back to head staff if the type has none).
  const pingRoles = type.role_ids.filter((rid) => g.roles.cache.has(rid));
  if (!pingRoles.length) pingRoles.push(cfg.staffRoleId);

  const embed = new EmbedBuilder()
    .setColor(COLOR)
    .setAuthor({ name: `${type.emoji ? `${type.emoji} ` : ''}${type.name}` })
    .setTitle(`Ticket #${id}: ${subject}`.slice(0, 256))
    .setDescription(details.slice(0, 4000))
    .setFooter({ text: 'A staff member will be with you shortly.' })
    .setTimestamp();
  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('ticket:claim').setLabel('Claim').setStyle(ButtonStyle.Primary),
    new ButtonBuilder().setCustomId('ticket:close').setLabel('Close').setStyle(ButtonStyle.Danger),
  );
  await channel.send({
    content: `${user} ${pingRoles.map((r) => `<@&${r}>`).join(' ')}`,
    embeds: [embed], components: [row],
    allowedMentions: { users: [user.id], roles: pingRoles },
  });

  emit('ticket.created', id, { message: first });
  return interaction.editReply(`Your ticket is open: ${channel}`);
}

async function claimTicket(ticketId, staff) {
  const res = q.claim.run({ id: ticketId, claimed_by: staff.id, claimed_by_name: staff.name });
  if (!res.changes) return false;
  logSystem(ticketId, `Claimed by ${staff.name}`);
  emit('ticket.updated', ticketId);
  const t = q.getTicket.get(ticketId);
  const channel = await client.channels.fetch(t.channel_id).catch(() => null);
  channel?.send({ embeds: [new EmbedBuilder().setColor(COLOR).setDescription(`🙋 **${staff.name}** claimed this ticket.`)] }).catch(() => {});
  return true;
}

async function closeTicket(ticketId, closer, reason = null) {
  const t = q.getTicket.get(ticketId);
  if (!t || t.status !== 'open') return false;
  q.close.run({ id: ticketId, closed_at: Date.now(), closed_by: closer.name, close_reason: reason });
  openByChannel.delete(t.channel_id);
  logSystem(ticketId, `Closed by ${closer.name}${reason ? ` — ${reason}` : ''}`);
  emit('ticket.updated', ticketId);

  const summary = new EmbedBuilder()
    .setColor(0xed4245)
    .setTitle(`Ticket #${ticketId} closed`)
    .addFields(
      { name: 'Type', value: t.type_name || '—', inline: true },
      { name: 'Opened by', value: `<@${t.user_id}>`, inline: true },
      { name: 'Closed by', value: closer.name, inline: true },
      { name: 'Reason', value: reason || '—' },
    )
    .setDescription(`[View transcript](${transcriptUrl(ticketId)})`)
    .setTimestamp();

  const channel = await client.channels.fetch(t.channel_id).catch(() => null);
  if (channel) {
    await channel.send({ embeds: [new EmbedBuilder().setColor(0xed4245).setDescription('🔒 Closing this ticket in 5 seconds…')] }).catch(() => {});
    setTimeout(() => channel.delete(`Ticket #${ticketId} closed`).catch(() => {}), 5000);
  }
  if (cfg.logChannelId) {
    const log = await client.channels.fetch(cfg.logChannelId).catch(() => null);
    log?.send({ embeds: [summary] }).catch(() => {});
  }
  client.users.send(t.user_id, { embeds: [summary] }).catch(() => {}); // DMs may be closed
  return true;
}

async function sendFromWeb(ticketId, staff, content) {
  const t = q.getTicket.get(ticketId);
  if (!t || t.status !== 'open') throw new Error('Ticket is not open');
  const channel = await client.channels.fetch(t.channel_id);
  const msg = await channel.send({
    embeds: [new EmbedBuilder().setColor(COLOR).setAuthor({ name: staff.name, iconURL: staff.avatar }).setDescription(content)],
    allowedMentions: { parse: [] },
  });
  const row = {
    id: msg.id, ticket_id: ticketId, author_id: staff.id, author_name: staff.name, author_avatar: staff.avatar,
    content, attachments: '[]', is_staff: 1, via_web: 1, created_at: msg.createdTimestamp,
  };
  addMessage(row);
  emit('message.created', ticketId, { message: row });
  return row;
}

// ---------- Interaction routing ----------
client.on(Events.InteractionCreate, async (i) => {
  try {
    const ticket = i.channelId ? openByChannel.get(i.channelId) : null;
    const me = i.user ? { id: i.user.id, name: displayName(i.user) } : null;
    const eph = (content) => i.reply({ content, flags: MessageFlags.Ephemeral });
    const notTicket = () => eph('This is not an open ticket channel.');
    const staffOnly = () => eph('Only staff for this ticket type can do that.');

    if (i.isChatInputCommand()) {
      switch (i.commandName) {
        case 'panel': {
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
          if (!ticket) return notTicket();
          if (!canHandle(i.member, ticket)) return staffOnly();
          return eph((await claimTicket(ticket.id, me)) ? 'Claimed.' : 'Could not claim.');
        }
        case 'add':
        case 'remove': {
          if (!ticket) return notTicket();
          if (!canHandle(i.member, ticket)) return staffOnly();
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

    if (i.isButton()) {
      if (i.customId.startsWith('ticket:open')) {
        // 'ticket:open' (old v1 panels) falls back to the first enabled type.
        const typeId = i.customId.split(':')[2];
        const type = typeId ? getType(typeId) : getTypes().find((t) => t.enabled);
        if (!type || !type.enabled) return eph('This ticket type is no longer available.');
        const modal = new ModalBuilder().setCustomId(`ticket:modal:${type.id}`).setTitle(`Open ticket: ${type.name}`.slice(0, 45)).addComponents(
          new ActionRowBuilder().addComponents(
            new TextInputBuilder().setCustomId('subject').setLabel('Subject').setStyle(TextInputStyle.Short).setMaxLength(100).setRequired(true),
          ),
          new ActionRowBuilder().addComponents(
            new TextInputBuilder().setCustomId('details').setLabel('Describe your issue').setStyle(TextInputStyle.Paragraph).setMaxLength(2000).setRequired(true),
          ),
        );
        return i.showModal(modal);
      }
      if (i.customId === 'ticket:claim') {
        if (!ticket) return notTicket();
        if (!canHandle(i.member, ticket)) return staffOnly();
        return eph((await claimTicket(ticket.id, me)) ? 'Claimed.' : 'Could not claim.');
      }
      if (i.customId === 'ticket:close') {
        if (!ticket) return notTicket();
        if (!canHandle(i.member, ticket) && i.user.id !== ticket.userId) return staffOnly();
        await eph('Closing…');
        return closeTicket(ticket.id, me);
      }
    }

    if (i.isModalSubmit() && i.customId.startsWith('ticket:modal:')) {
      const type = getType(i.customId.split(':')[2]);
      if (!type || !type.enabled) return eph('This ticket type is no longer available.');
      return createTicket(i, type, i.fields.getTextInputValue('subject').trim(), i.fields.getTextInputValue('details').trim());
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
  if (!ticket || msg.author.id === client.user.id) return; // bot's own messages are logged explicitly
  const row = {
    id: msg.id, ticket_id: ticket.id, author_id: msg.author.id,
    author_name: msg.member?.displayName || displayName(msg.author),
    author_avatar: msg.author.displayAvatarURL({ size: 64 }),
    content: msg.content,
    attachments: JSON.stringify(msg.attachments.map((a) => ({ url: a.url, name: a.name, type: a.contentType }))),
    is_staff: msg.member && canHandle(msg.member, ticket) ? 1 : 0, via_web: 0, created_at: msg.createdTimestamp,
  };
  if (addMessage(row)) {
    bus.emit('event', { type: 'message.created', ownerId: ticket.userId, typeId: ticket.typeId, ticketId: ticket.id, message: row });
  }
});

// Channel deleted by hand → close the ticket.
client.on(Events.ChannelDelete, (ch) => {
  const ticket = openByChannel.get(ch.id);
  if (!ticket) return;
  openByChannel.delete(ch.id);
  q.close.run({ id: ticket.id, closed_at: Date.now(), closed_by: 'System', close_reason: 'Channel deleted' });
  emit('ticket.updated', ticket.id);
});

module.exports = {
  client,
  start: () => client.login(cfg.token),
  getAccess, claimTicket, closeTicket, sendFromWeb,
  guildMeta, postPanel, deletePanel, refreshPanels, listPanels, buildPanel,
};
