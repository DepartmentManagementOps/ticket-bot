const {
  Client, GatewayIntentBits, Partials, Events, ChannelType, PermissionFlagsBits, MessageFlags, ActivityType,
  ActionRowBuilder, ButtonBuilder, ButtonStyle, StringSelectMenuBuilder, StringSelectMenuOptionBuilder, UserSelectMenuBuilder, ModalBuilder, TextInputBuilder, TextInputStyle,
  EmbedBuilder, AttachmentBuilder, SlashCommandBuilder, OverwriteType,
} = require('discord.js');
const cfg = require('./config');
const bus = require('./bus');
const access = require('./access');
const settings = require('./settings');
const panels = require('./panels');
const { q, addMessage, prep, getTypes, getType, PRIORITIES } = require('./db');
const { renderTranscript } = require('./transcript');
const roster = require('./roster');
const turnOf = require('./turn');   // [DMO change] whose turn it is (src/turn.js)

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
// Channel name from the template setting: {type}, {number}, {user}. Discord allows lowercase letters, digits, - and _.
// [DMO change] A type name too long for 20 characters keeps its last word and the first letter of the others
// ("Middle Management Report" → mm-report), instead of being cut mid-word (middle-management-re).
function typeSlug(name) {
  const full = String(name || 'ticket').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  if (full.length <= 20) return full || 'ticket';
  const words = full.split('-');
  const short = words.length > 1 ? `${words.slice(0, -1).map((w) => w[0]).join('')}-${words[words.length - 1]}` : full;
  return short.length <= 20 ? short : slug(short);
}
function channelName(type, id, userName) {
  const name = String(S().channelNameTemplate || '{type}-{number}')
    .replace(/\{type\}/g, typeSlug(type?.name))
    .replace(/\{number\}/g, String(id).padStart(4, '0'))
    .replace(/\{user\}/g, slug(userName || 'user'))
    .toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/-{2,}/g, '-').replace(/^-|-$/g, '');
  return name.slice(0, 100) || `ticket-${id}`;
}
// The ticket on the desk: HQ's while it is the desk (src/hq.js), else this dashboard's.
const transcriptUrl = (id) => require('./hq').deskUrl(id);
const displayName = (u) => u.globalName || u.username;
// A channel permission for a member or a role by ID. Saying which it is matters: by ID alone discord.js only accepts
// people it has in memory, so after a restart a reopened ticket (or a type move) failed for an opener it hadn't seen.
const forMember = (id, allow) => ({ id, allow, type: OverwriteType.Member });
const forRole = (id, allow) => ({ id, allow, type: OverwriteType.Role });
// Why Discord wouldn't make a ticket channel, in words staff can act on.
const whyNoChannel = (err) => {
  const m = String(err?.message || err);
  return /Missing Permissions|Missing Access/i.test(m) ? 'The bot is missing Manage Channels or Manage Roles (or can’t see the ticket category)'
    : /maximum number|30013/i.test(m) ? 'The ticket category is full (Discord allows 50 channels in one)'
      : /Unknown Channel|parent_id|Invalid Form Body/i.test(m) ? 'The ticket category set for this type no longer exists'
        : /cached User or Role|Unknown (Role|User|Member)/i.test(m) ? 'A role or person set on this ticket type isn’t in the server any more'
          : 'Discord wouldn’t make the channel. Try again in a minute';
};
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
// People who get a ticket type besides its roles: the people named on it (dashboard → Ticket types → People), and
// roster members its roster rule matches (rank, roster or department on the DMO Roster; see src/roster.js).
const usersForType = (type) => [...new Set([...(type?.user_ids || []), ...roster.matching(type?.roster_rule)])];
// Who is pinged: the named people always; roster-matched people only if the rule says so (at most 40, to fit a message).
const pingUsersFor = (type) => [...new Set([...(type?.user_ids || []),
  ...(type?.roster_rule?.ping ? roster.matching(type.roster_rule).slice(0, 40) : [])])];

// Category for new/transferred ticket channels: the type's own, else the default, else none.
// [DMO change] With neither set (or both gone), the category of the channel holding the first ticket panel, so tickets
// don't land outside every category.
const panelCategory = (g) => q.listPanels.all().map((p) => g.channels.cache.get(p.channel_id)?.parentId).find(Boolean) || null;
const categoryFor = (type, g = guild()) => [type?.category_id, S().categoryId].find((cid) => cid && g.channels.cache.has(cid)) || panelCategory(g);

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
  return { embeds: [...require('./notice').embeds(p), embed], components: rows };   // [DMO change] a known issue above the panel (src/notice.js)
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

// Search server members by name for the dashboard's people pickers.
async function searchMembers(query) {
  const g = guild();
  if (!g || !query) return [];
  const found = await g.members.search({ query: String(query).slice(0, 32), limit: 10 }).catch(() => null);
  return found ? [...found.values()].map((m) => ({ id: m.id, name: m.displayName, username: m.user.username, avatar: m.displayAvatarURL({ size: 64 }) })) : [];
}

// Look up a user for the blacklist form.
async function lookupUser(userId) {
  const u = await client.users.fetch(userId).catch(() => null);
  return u ? { id: u.id, name: displayName(u), avatar: u.displayAvatarURL({ size: 64 }) } : null;
}

// ---------- Slash command ----------
// Commands for working inside a ticket (same actions as the ticket's buttons). All setup is on the dashboard.
const priorityChoices = PRIORITIES.map((p) => ({ name: `${PRIORITY_ICON[p]} ${p[0].toUpperCase()}${p.slice(1)}`, value: p }));
const commands = [
  new SlashCommandBuilder().setName('add').setDescription('Add someone to this ticket')
    .addUserOption((o) => o.setName('user').setDescription('Who to add').setRequired(true)),
  new SlashCommandBuilder().setName('remove').setDescription('Remove someone from this ticket')
    .addUserOption((o) => o.setName('user').setDescription('Who to remove').setRequired(true)),
  new SlashCommandBuilder().setName('claim').setDescription('Claim this ticket')
    .addBooleanOption((o) => o.setName('take_over').setDescription('Take it over if someone else has claimed it')),
  new SlashCommandBuilder().setName('unclaim').setDescription('Release your claim so someone else can take this ticket'),
  new SlashCommandBuilder().setName('close').setDescription('Close this ticket')
    .addStringOption((o) => o.setName('reason').setDescription('Why is it being closed?').setMaxLength(500)),
  new SlashCommandBuilder().setName('rename').setDescription('Change this ticket\'s subject')
    .addStringOption((o) => o.setName('subject').setDescription('New subject').setRequired(true).setMaxLength(100)),
  new SlashCommandBuilder().setName('priority').setDescription('Set this ticket\'s priority')
    .addStringOption((o) => o.setName('level').setDescription('Priority').setRequired(true).addChoices(...priorityChoices)),
  new SlashCommandBuilder().setName('transfer').setDescription('Move this ticket to another ticket type (and its team)')
    .addStringOption((o) => o.setName('type').setDescription('Ticket type').setRequired(true).setAutocomplete(true))   // [DMO change] the note option follows
    .addStringOption((o) => o.setName('note').setDescription('Handover note for the next team').setRequired(true).setMaxLength(1000)),   // [DMO change] src/handover.js
  new SlashCommandBuilder().setName('note').setDescription('Add an internal note (only staff see it, on the dashboard)')
    .addStringOption((o) => o.setName('text').setDescription('Note').setRequired(true).setMaxLength(2000)),
  new SlashCommandBuilder().setName('snippet').setDescription('Show a saved reply only to you, to copy and send yourself')
    .addStringOption((o) => o.setName('name').setDescription('Saved reply').setRequired(true).setAutocomplete(true)),
  turnOf.COMMAND,   // [DMO change] /waiting (src/turn.js)
  require('./stages').command,   // [DMO change] /stage (src/stages.js)
].map((c) => c.toJSON());

// Ticket types or settings changed on the dashboard: re-render posted panels once things settle.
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
  // The sweeps read their settings on every run, so turning them on or off needs no restart.
  const sweep = () => {
    remindUnanswered().catch((e) => console.error('Reminder sweep failed:', e.message));
    sweepInactive().catch((e) => console.error('Inactivity sweep failed:', e.message));
    targets.sweepDue().catch((e) => console.error('Reply target sweep failed:', e.message));   // [DMO change]
    notices.sweep().catch((e) => console.error('Notice sweep failed:', e.message));   // [DMO change] expired known issue notices (src/notice.js)
  };
  setInterval(sweep, 60_000).unref();
  sweep();
  const n = getTypes().length;
  console.log(`Bot ready as ${c.user.tag} — ${openByChannel.size} open tickets, ${n} ticket types`);
  if (!n) console.log('No ticket types yet: create them on the dashboard → Settings → Ticket types.');
});

// ---------- Ticket form ----------
const questionsFor = (type) => (type.questions?.length ? type.questions : [{ label: S().defaultQuestion, style: 'paragraph', required: true, placeholder: '' }]).slice(0, 4);

// The form asks only the questions (the type's own, else the default one); no separate Subject. The ticket's subject
// comes from the answers (subjectFrom).
function buildModal(type) {
  const modal = new ModalBuilder().setCustomId(`ticket:modal:${type.id}`).setTitle(`Open ticket: ${type.name}`.slice(0, 45));
  const rows = [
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

/** A ticket's subject from its form: the first line of the first long answer (else the first answer), up to 80
 *  characters cut at a word; the type's name when nothing was written. Staff can rename it. */
function subjectFrom(type, answers) {
  const pick = answers.find((x, i) => x.a && (questionsFor(type)[i]?.style !== 'short')) || answers.find((x) => x.a);
  let s = String(pick?.a || '').split('\n').map((l) => l.trim()).find(Boolean) || '';
  s = s.replace(/[*_~`>#|]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (s.length > 80) s = `${s.slice(0, 80).replace(/\s+\S*$/, '')}…`;
  return s || type.name;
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

// ---------- Ticket controls (buttons on the first message of every ticket) ----------
const btn = (id, label, emoji, style = ButtonStyle.Secondary) => {
  const b = new ButtonBuilder().setCustomId(id).setLabel(label).setStyle(style);
  if (emoji) b.setEmoji(emoji);
  return b;
};
const row = (...c) => new ActionRowBuilder().addComponents(...c);

function ticketControls(id) {
  return [
    row(
      btn('ticket:claim', 'Claim / Release', '🙋', ButtonStyle.Primary),
      btn('ticket:close', 'Close', '🔒', ButtonStyle.Danger),
      new ButtonBuilder().setLabel('Dashboard').setStyle(ButtonStyle.Link).setURL(transcriptUrl(id)),
    ),
    row(
      btn('ticket:act:prio', 'Priority', '🚩'),
      btn('ticket:act:rename', 'Rename', '✏️'),
      btn('ticket:act:transfer', 'Transfer', '🔀'),
      btn('ticket:act:people', 'People', '👥'),
      btn('ticket:act:note', 'Note', '📝'),
    ),
  ];
}

// ---------- Ticket actions ----------
// The opener's roster entry, for the ticket channel. The opener can see the channel, so only what their own
// profile shows: rank, roster, departments, LOA. Strikes and quota are on the dashboard (staff only).
function rosterCard(userId) {
  const m = roster.get(userId);
  const embed = new EmbedBuilder().setColor(COLOR_OF());
  if (!m) return embed.setAuthor({ name: 'Roster' }).setDescription('Not on the roster, or their Discord account is not linked to a roster entry.');
  const fields = [
    { name: 'Rank', value: m.rank || '—', inline: true },
    { name: 'Roster', value: m.roster || '—', inline: true },
    { name: 'Employee №', value: m.emp || '—', inline: true },
  ];
  const depts = [...(m.leadership || []).map((r) => `Leadership · ${r}`), ...(m.depts || []).map((d) => `${d.dept} · ${d.title}`)];
  if (depts.length) fields.push({ name: 'Departments', value: depts.join('\n').slice(0, 1024) });
  if (m.loa) fields.push({ name: 'On leave', value: `Until ${m.loa.end}`, inline: true });
  if (m.joined) fields.push({ name: 'Joined', value: m.joined, inline: true });
  embed.setAuthor({ name: 'Roster' }).setTitle(String(m.roblox || m.discord || m.emp).slice(0, 256)).addFields(fields);
  if (m.url) embed.setURL(m.url);
  return embed;
}

/** What the bot says first in a new ticket. With the type's opening message set (dashboard or HQ → Ticket types),
 *  the way Ticket Tool does it: the heading, the opener | the staff pinged, the message in a box, then the form;
 *  without it, the pings and the form. {user}, {staff}, {subject}, {number} and {type} in the message are filled in. */
function openingMessage({ type, user, id, subject, answers, pingRoles = [], pingUsers = [], earlier = 0, asked = true }) {
  const staffList = [...pingRoles.map((r) => `<@&${r}>`), ...pingUsers.map((u) => `<@${u}>`)];
  const number = String(id).padStart(4, '0');
  const fill = (s) => String(s || '').replace(/\{(user|staff|subject|number|type)\}/gi, (_, k) => ({
    user: `${user}`, staff: staffList.join(' / ') || 'the team', subject, number: `#${number}`, type: type.name,
  })[k.toLowerCase()]);
  const title = fill(type.intro_title).trim(), message = fill(type.intro_message).trim();
  const form = new EmbedBuilder()
    .setColor(COLOR_OF())
    .setAuthor({ name: `${type.emoji ? `${type.emoji} ` : ''}${type.name} · File № ${number}` })
    .setFooter({ text: `${!message && S().welcomeMessage ? `${S().welcomeMessage} · ` : ''}${earlier} earlier ticket(s) from this user` })
    .setTimestamp();
  if (asked) form.setTitle(subject.slice(0, 256));   // a subject the opener typed (forms before 2.7); else it's their answer
  if (answers.length === 1) form.setDescription((answers[0].a || '—').slice(0, 4000));
  else if (answers.length) form.addFields(answers.map((x) => ({ name: x.q.slice(0, 256), value: (x.a || '—').slice(0, 1024) })));
  const embeds = [form];
  if (message) embeds.unshift(new EmbedBuilder().setColor(COLOR_OF()).setDescription(message.slice(0, 4000)));
  const content = title || message
    ? `${title ? `# ${title.slice(0, 200)}\n` : ''}${user}${staffList.length ? ` | ${staffList.join(' / ')}` : ''}`
    : [`${user}`, ...staffList].join(' ');
  return { content: content.slice(0, 2000), embeds, allowedMentions: { users: [user.id, ...pingUsers], roles: pingRoles } };
}

async function createTicket(interaction, type, subject, answers, asked = false) {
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
      name: channelName(type, id, user.username),
      type: ChannelType.GuildText,
      parent: parentId || undefined,
      topic: `${type.name} ticket #${id} · ${user.username} · ${subject}`.slice(0, 1024),
      permissionOverwrites: [
        { id: g.roles.everyone.id, deny: [P.ViewChannel] },
        forMember(user.id, allow),
        ...roleIds.map((r) => forRole(r, allow)),
        ...usersForType(type).filter((u) => u !== user.id).map((u) => forMember(u, allow)),
        forMember(client.user.id, [...allow, P.ManageChannels]),
      ],
    });
  } catch (err) {
    q.deleteTicket.run(id);
    console.error('Channel create failed:', err.message);
    return interaction.editReply(`Could not create your ticket channel. Please tell a staff member.\n-# ${whyNoChannel(err)}`);
  }

  q.setChannel.run(channel.id, id);
  openByChannel.set(channel.id, { id, userId: user.id, typeId: type.id });
  updatePresence();

  // Store the form answers as the opening message so they appear in the transcript.
  const body = answers.length === 1 ? answers[0].a : answers.map((x) => `**${x.q}**\n${x.a || '—'}`).join('\n\n');
  const first = {
    id: `open-${id}`, ticket_id: id, author_id: user.id, author_name: displayName(user),
    author_avatar: user.displayAvatarURL({ size: 64 }), content: asked ? `**${subject}**\n${body}` : body,
    attachments: '[]', is_staff: 0, via_web: 0, created_at: now,
  };
  addMessage(first);

  const pingRoles = pingRolesFor(type);
  const pingUsers = pingUsersFor(type).filter((u) => u !== user.id);
  const history = q.userHistory.get(g.id, user.id);
  await channel.send({
    ...openingMessage({ type, user, id, subject, answers, pingRoles, pingUsers, earlier: history.total - 1, asked }),
    components: ticketControls(id),
  });

  if (S().rosterCard && roster.configured()) {
    channel.send({ embeds: [rosterCard(user.id)], allowedMentions: { parse: [] } }).catch((e) => console.error('Roster card failed:', e.message));
  }

  emit('ticket.created', id, { message: first });
  return interaction.editReply(`Your ticket is open: ${channel}`);
}

async function claimTicket(ticketId, staff, { force = false } = {}) {
  const before = q.getTicket.get(ticketId);
  if (before && before.user_id === staff.id) return false;   // [DMO change] nobody claims a ticket they opened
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
    for (const r of newRoles) await channel.permissionOverwrites.edit(r, allow, { type: OverwriteType.Role }).catch(() => {});
    const oldUsers = usersForType(getType(t.type_id)).filter((u) => u !== t.user_id);
    const newUsers = usersForType(type).filter((u) => u !== t.user_id);
    for (const u of oldUsers) if (!newUsers.includes(u)) await channel.permissionOverwrites.delete(u).catch(() => {});
    for (const u of newUsers) await channel.permissionOverwrites.edit(u, allow, { type: OverwriteType.Member }).catch(() => {});
    const parentId = categoryFor(type, g);
    await channel.edit({ name: channelName(type, t.id, t.user_name), ...(parentId && parentId !== channel.parentId ? { parent: parentId, lockPermissions: false } : {}) }).catch(() => {});
  }
  q.setType.run({ id: ticketId, type_id: type.id, type_name: type.name });
  stageDesk.moved(ticketId, type);   // [DMO change] the stage starts over on the new type
  q.unclaim.run(ticketId);
  turnOf.restart(ticketId);   // [DMO change] the new team's turn, from now
  const entry = channel && openByChannel.get(channel.id);
  if (entry) entry.typeId = type.id;
  logSystem(ticketId, `${staff.name} transferred the ticket to ${type.name}`);
  emit('ticket.updated', ticketId, { prevTypeId: t.type_id });
  if (channel) {
    const ping = pingRolesFor(type);
    const pingUsers = pingUsersFor(type).filter((u) => u !== t.user_id);
    channel.send({
      content: [...ping.map((r) => `<@&${r}>`), ...pingUsers.map((u) => `<@${u}>`)].join(' ') || undefined,
      ...notice(`🔀 **${staff.name}** moved this ticket to **${type.emoji ? `${type.emoji} ` : ''}${type.name}**.`),
      allowedMentions: { roles: ping, users: pingUsers },
    }).catch(() => {});
  }
  return true;
}

// [DMO change] Said when someone tries to claim (or be given) a ticket they opened.
const OWN_TICKET = 'You opened this ticket, so someone else on the team has to handle it.';

// Ticket channels waiting to be deleted after a close: ticket id -> timer.
const pendingDelete = new Map();

async function closeTicket(ticketId, closer, reason = null) {
  const t = q.getTicket.get(ticketId);
  if (!t || t.status !== 'open') return false;
  q.close.run({ id: ticketId, closed_at: Date.now(), closed_by: closer.name, closed_by_id: closer.id || null, close_reason: reason });
  closeReq.clear(ticketId);   // [DMO change] an unanswered close request goes with the close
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

  const { closeDelaySeconds: delay, ratings, dmOnClose, dmTranscript } = S();
  // Transcripts go to the ticket type's own channel if it has one, else the default log channel.
  const logChannelId = getType(t.type_id)?.log_channel_id || S().logChannelId;
  const channel = await channelOf(t);
  if (channel) {
    if (delay) await channel.send(notice(`🔒 Closing this ticket in ${delay} second${delay === 1 ? '' : 's'}…`, RED)).catch(() => {});
    // Remembered until it runs, so reopening within the delay keeps the channel (reopenTicket).
    pendingDelete.set(ticketId, setTimeout(() => { pendingDelete.delete(ticketId); channel.delete(`Ticket #${ticketId} closed`).catch(() => {}); }, delay * 1000));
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
  // The opener's copy links to this dashboard, where they can read their own tickets (HQ is for staff).
  const dm = { embeds: dmOnClose ? [EmbedBuilder.from(summary).setDescription(`[View transcript](${require('./hq').localUrl(ticketId)})`)] : [] };
  stageDesk.toDm(dm, t);   // [DMO change] the stage it reached
  if (dmOnClose && dmTranscript) {
    const html = renderTranscript(closed, q.messages.all(ticketId), { includeNotes: false, brand: brandName() });
    dm.files = [new AttachmentBuilder(Buffer.from(html, 'utf8'), { name: `ticket-${String(ticketId).padStart(4, '0')}.html` })];
  }
  if (ratings) {
    dm.content = 'How did we do? Your rating helps the team improve.';
    dm.components = [new ActionRowBuilder().addComponents([1, 2, 3, 4, 5].map((n) =>
      new ButtonBuilder().setCustomId(`ticket:rate:${ticketId}:${n}`).setLabel('★'.repeat(n)).setStyle(n >= 4 ? ButtonStyle.Success : ButtonStyle.Secondary)))];
  }
  client.users.send(t.user_id, dm).catch(() => {});
  return true;
}

// [DMO change] Close requests: staff ask the opener if it's sorted (src/closerequest.js).
const closeReq = require('./closerequest')({ channelOf, logSystem, emit, closeTicket });
const turns = turnOf({ logSystem, emit });   // [DMO change] staff set whose turn it is (src/turn.js)
// [DMO change] Reply targets: ping once per turn when a ticket is past its type's target (src/targets.js).
const targets = require('./targets')({ channelOf, logSystem, notice, pingRolesFor, pingUsersFor, guild });
// [DMO change] Known issue notices on panels (src/notice.js).
const notices = require('./notice')({ client, buildPanel, listPanels });
const ratingComment = require('./ratingcomment')({ emit });   // [DMO change] what went wrong after a low rating (src/ratingcomment.js)
const handover = require('./handover')({ addNote, transferTicket, getType });   // [DMO change] handover notes on moves (src/handover.js)
// [DMO change] Stages on appeals and reports (src/stages.js).
const stageDesk = require('./stages')({ channelOf, logSystem, emit });

function markFirstResponse(ticketId, authorId, at) {
  const t = q.getTicket.get(ticketId);
  if (t && !t.first_response_at && authorId !== t.user_id) q.setFirstResponse.run(at, ticketId);
}

// A staff reply from the website, posted as plain text like a person's message, with a small line under it saying
// who wrote it (it's a real person, not the bot). via: where it was written ("HQ" or "the dashboard").
// files: [{ name, data: Buffer }] sent with the reply (HQ: up to 4, 8 MB together).
const REPLY_MAX = 1900;   // Discord's 2000, less the line under it
const replyLine = (staff, via) => `-# ${String(staff.name).replace(/[*_~`|>#\\[\]]/g, '')} · staff, replying from ${via}`;
async function sendFromWeb(ticketId, staff, content, files = [], via = 'the website') {
  const t = q.getTicket.get(ticketId);
  if (!t || t.status !== 'open') throw new Error('Ticket is not open');
  const channel = await client.channels.fetch(t.channel_id);
  const msg = await channel.send({
    content: `${content ? `${content.slice(0, REPLY_MAX)}\n` : ''}${replyLine(staff, via)}`,
    files: files.map((f) => new AttachmentBuilder(f.data, { name: f.name })),
    // [DMO change] People pinged from HQ's desk (<@id>) are pinged for real; roles and @everyone never are.
    allowedMentions: { parse: [], users: [...new Set([...String(content || '').matchAll(/<@!?(\d{17,20})>/g)].map((m) => m[1]))].slice(0, 25) },
  });
  const row = {
    id: msg.id, ticket_id: ticketId, author_id: staff.id, author_name: staff.name, author_avatar: staff.avatar,
    content: content || '', attachments: JSON.stringify([...msg.attachments.values()].map((a) => ({ url: a.url, name: a.name, type: a.contentType, size: a.size }))),
    is_staff: 1, via_web: 1, created_at: msg.createdTimestamp,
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

// Reopen a closed ticket (staff, from HQ or the dashboard). Its channel comes back: the same one if the close delay
// hasn't run out, else a new one with the same people, where the opener is pinged. The history stays on the desk.
async function reopenTicket(ticketId, staff) {
  const t = q.getTicket.get(ticketId);
  if (!t || t.status !== 'closed') return false;
  const g = guild();
  if (!g) return 'The bot isn’t connected to Discord right now. Try again in a minute';   // [DMO change] said, not a server error
  const type = getType(t.type_id) || { name: t.type_name, role_ids: [], user_ids: [], roster_rule: null };
  let channel = null;
  if (pendingDelete.has(ticketId)) {
    clearTimeout(pendingDelete.get(ticketId));
    pendingDelete.delete(ticketId);
    channel = await channelOf(t);
  }
  if (!channel) {
    const allow = [P.ViewChannel, P.SendMessages, P.ReadMessageHistory, P.AttachFiles, P.EmbedLinks];
    const parentId = categoryFor(type, g);
    try {
      channel = await g.channels.create({
        name: channelName(type, t.id, t.user_name),
        type: ChannelType.GuildText,
        parent: parentId || undefined,
        topic: `${t.type_name || 'Ticket'} ticket #${t.id} · ${t.user_name} · ${t.subject}`.slice(0, 1024),
        permissionOverwrites: [
          { id: g.roles.everyone.id, deny: [P.ViewChannel], type: OverwriteType.Role },
          forMember(t.user_id, allow),
          ...rolesForType(type).map((r) => forRole(r, allow)),
          ...usersForType(type).filter((u) => u !== t.user_id).map((u) => forMember(u, allow)),
          ...(client.user ? [forMember(client.user.id, [...allow, P.ManageChannels])] : []),
        ],
      });
    } catch (err) {
      console.error(`Reopen #${ticketId}: channel create failed:`, err.message);
      return whyNoChannel(err);
    }
    q.setChannel.run(channel.id, ticketId);
  }
  q.reopen.run({ id: ticketId, at: Date.now() });
  closeReq.clear(ticketId);   // [DMO change] a reopened ticket starts without a close request
  turnOf.restart(ticketId);   // [DMO change] and on staff's turn, from now
  ratingComment.clear(ticketId);   // [DMO change] the rating comment goes with the rating
  stageDesk.reopened(ticketId);   // [DMO change] decided goes back under review
  openByChannel.set(channel.id, { id: ticketId, userId: t.user_id, typeId: t.type_id });
  updatePresence();
  logSystem(ticketId, `Reopened by ${staff.name}`);
  emit('ticket.updated', ticketId);
  channel.send({
    content: `<@${t.user_id}>`,
    embeds: [new EmbedBuilder().setColor(COLOR_OF())
      .setAuthor({ name: `${type.emoji ? `${type.emoji} ` : ''}${t.type_name || 'Ticket'} · File № ${String(t.id).padStart(4, '0')}` })
      .setTitle(String(t.subject || 'Ticket').slice(0, 256))
      .setDescription(`🔓 **${staff.name}** reopened this ticket.${t.close_reason ? `\nIt was closed: ${t.close_reason}`.slice(0, 600) : ''}\n[Earlier messages](${transcriptUrl(ticketId)})`)],
    components: ticketControls(ticketId),
    allowedMentions: { users: [t.user_id] },
  }).catch(() => {});
  return true;
}

// People added to a ticket by hand (/add, or HQ): the channel's member overwrites, less the opener, the bot and the
// people its type gives it to.
async function ticketPeople(ticketId) {
  const t = q.getTicket.get(ticketId);
  const channel = t?.status === 'open' ? await channelOf(t) : null;
  if (!channel) return [];
  const skip = new Set([t.user_id, client.user?.id, ...usersForType(getType(t.type_id))]);
  const ids = [...channel.permissionOverwrites.cache.values()].filter((o) => o.type === OverwriteType.Member && !skip.has(o.id)).map((o) => o.id).slice(0, 25);
  return Promise.all(ids.map(async (id) => (await lookupUser(id)) || { id, name: null, avatar: null }));
}

// Add or remove one person (HQ). Returns true, or an error message.
async function setPerson(ticketId, staff, userId, adding) {
  const t = q.getTicket.get(ticketId);
  if (!t || t.status !== 'open') return 'The ticket is closed';
  if (!adding && userId === t.user_id) return 'The opener can’t be removed from their own ticket';
  const channel = await channelOf(t);
  if (!channel) return 'The ticket’s channel is missing';
  const u = await client.users.fetch(userId).catch(() => null);
  if (!u || u.bot) return 'That person isn’t on the server';
  await changePeople(channel, { id: t.id, userId: t.user_id }, staff, [u], adding);
  emit('ticket.updated', ticketId);
  return true;
}

// Who a ticket can be assigned to: the people its type is given to (named, roster rule) and the cached members of
// its roles. Roster names where the roster knows them.
async function ticketHandlers(ticketId) {
  const t = q.getTicket.get(ticketId);
  const g = guild();
  if (!t || !g) return [];
  const type = getType(t.type_id);
  const names = new Map(usersForType(type).map((id) => [id, g.members.cache.get(id)?.displayName || null]));
  for (const r of rolesForType(type)) g.roles.cache.get(r)?.members.forEach((m) => { if (!m.user.bot) names.set(m.id, m.displayName); });
  names.delete(t.user_id);
  const list = [...names].slice(0, 80).map(([id, name]) => ({ id, name: roster.get(id)?.roblox || name }));
  for (const x of list) if (!x.name) x.name = (await lookupUser(x.id))?.name || x.id;
  return list.sort((a, b) => String(a.name).localeCompare(String(b.name)));
}

// Give a ticket to someone on its team (a claim made for them). `to`: { id, name }.
async function assignTicket(ticketId, staff, to) {
  const t = q.getTicket.get(ticketId);
  if (!t || t.status !== 'open') return false;
  if (!q.claim.run({ id: ticketId, claimed_by: to.id, claimed_by_name: to.name, at: Date.now(), force: 1 }).changes) return false;
  logSystem(ticketId, to.id === staff.id ? `Claimed by ${staff.name}` : `${staff.name} assigned the ticket to ${to.name}`);
  emit('ticket.updated', ticketId);
  if (to.id !== staff.id) {
    (await channelOf(t))?.send({ content: `<@${to.id}>`, ...notice(`📌 **${staff.name}** assigned this ticket to <@${to.id}>.`), allowedMentions: { users: [to.id] } }).catch(() => {});
  }
  return true;
}

// Tags on a ticket (src/tags.js): stored and logged; nothing is posted in Discord.
function tagTicket(ticketId, staff, list) {
  const t = q.getTicket.get(ticketId);
  if (!t) return false;
  const before = require('./tags').parse(t.tags);
  const added = list.filter((x) => !before.includes(x)), removed = before.filter((x) => !list.includes(x));
  if (!added.length && !removed.length) return true;
  q.setTags.run(JSON.stringify(list), ticketId);
  logSystem(ticketId, [added.length ? `${staff.name} tagged it ${added.join(', ')}` : '', removed.length ? `${added.length ? 'and' : staff.name} removed ${removed.join(', ')}` : ''].filter(Boolean).join(' '));
  emit('ticket.updated', ticketId);
  return true;
}

// ---------- Inactivity ----------
async function sweepInactive() {
  const { autoCloseHours, autoCloseGraceHours } = S();
  if (!autoCloseHours) return;
  const now = Date.now();
  const idleMs = autoCloseHours * 3600_000;
  const graceMs = autoCloseGraceHours * 3600_000;
  for (const t of turnOf.stale(cfg.guildId, now - idleMs)) {   // [DMO change] only tickets waiting on the member
    if (!t.stale_warned_at) {
      q.setStaleWarned.run(now, t.id);
      logSystem(t.id, `No reply from ${t.user_name || 'the member'} for ${autoCloseHours}h, auto-close warning sent`);   // [DMO change] the wording
      const ch = await channelOf(t);
      ch?.send({
        content: `<@${t.user_id}>`,
        ...notice(`We’re waiting on your reply. This ticket will close in **${autoCloseGraceHours}h** unless you reply.`, 0xc9a227),   // [DMO change] the wording
        allowedMentions: { users: [t.user_id] },
      }).catch(() => {});
    } else if (now - t.stale_warned_at >= graceMs) {
      await closeTicket(t.id, { id: null, name: 'System' }, 'Closed for inactivity');
    }
  }
}

// ---------- Reminders ----------
// Ping the type's team once when a ticket has waited this long with no staff reply and no claim.
async function remindUnanswered(now = Date.now()) {
  const mins = S().remindAfterMinutes;
  if (!mins) return 0;
  let n = 0;
  for (const t of q.remindCandidates.all(cfg.guildId, now - mins * 60_000)) {
    if (getType(t.type_id)?.reply_hours) continue;   // [DMO change] the type's reply target reminds instead (src/targets.js)
    q.setReminded.run(now, t.id);
    const type = getType(t.type_id);
    const roles = guild() ? pingRolesFor(type) : [];
    const users = pingUsersFor(type).filter((u) => u !== t.user_id);
    logSystem(t.id, `Unanswered for ${mins} min — team reminded`);
    const ch = await channelOf(t);
    await ch?.send({
      content: [...roles.map((r) => `<@&${r}>`), ...users.map((u) => `<@${u}>`)].join(' ') || undefined,
      ...notice(`⏳ This ticket has been waiting **${fmtDur(now - t.created_at)}** without a reply. Can someone pick it up?`, 0xc9a227),
      allowedMentions: { roles, users },
    }).catch(() => {});
    n += 1;
  }
  return n;
}

// ---------- Stats ----------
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
  row(new TextInputBuilder().setCustomId('reason').setLabel('Reason (optional)').setStyle(TextInputStyle.Paragraph).setMaxLength(500).setRequired(false)),
);
const textModal = (id, title, label, { value = '', max = 2000, style = TextInputStyle.Paragraph, required = true } = {}) => {
  const input = new TextInputBuilder().setCustomId('text').setLabel(label).setStyle(style).setMaxLength(max).setRequired(required);
  if (value) input.setValue(String(value).slice(0, max));
  return new ModalBuilder().setCustomId(id).setTitle(title).addComponents(row(input));
};

// Saved reply placeholders: {user} opener, {staff} sender, {ticket} ticket number.
const fillSnippet = (text, t, me) => text.replace(/\{user\}/g, t.user_name || 'there').replace(/\{staff\}/g, me.name).replace(/\{ticket\}/g, `#${t.id}`);

// Saved replies are never posted by the bot: staff get the filled-in text shown only to them, to copy, adjust and
// send as their own message.
const snippetText = (ticketId, me, snippet) => fillSnippet(snippet.content, q.getTicket.get(ticketId), me).slice(0, 2000);

// Add or remove people from a ticket channel. Returns a short result line.
async function changePeople(channel, ticket, me, list, adding) {
  const users = list.filter((u) => u.id !== client.user?.id && (adding || u.id !== ticket.userId));
  if (!users.length) return adding ? 'Nobody to add.' : 'The opener can\'t be removed from their own ticket.';
  for (const u of users) {
    if (adding) await channel.permissionOverwrites.edit(u.id, { ViewChannel: true, SendMessages: true, ReadMessageHistory: true, AttachFiles: true });
    else await channel.permissionOverwrites.delete(u.id).catch(() => {});
    logSystem(ticket.id, `${me.name} ${adding ? 'added' : 'removed'} ${displayName(u)}`);
  }
  const mentions = users.map((u) => `<@${u.id}>`).join(' ');
  channel.send({ ...notice(`👥 **${me.name}** ${adding ? 'added' : 'removed'} ${mentions}.`), allowedMentions: { users: adding ? users.map((u) => u.id) : [] } }).catch(() => {});
  return `${adding ? 'Added' : 'Removed'} ${mentions}.`;
}

// Slash commands: same actions as the ticket buttons.
async function handleCommand(i, ticket, me, eph) {
  if (!ticket) return eph('Use this inside an open ticket channel.');
  const o = i.options;
  if (i.commandName === 'close') {
    if (!canHandle(i.member, ticket) && i.user.id !== ticket.userId) return eph('Only staff for this ticket type (or the person who opened it) can close it.');
    await eph('Closing…');
    return closeTicket(ticket.id, me, o.getString('reason'));
  }
  if (!canHandle(i.member, ticket)) return eph('Only staff for this ticket type can do that.');
  if (i.commandName === 'waiting') return turns.command(i, ticket, me, eph);   // [DMO change] src/turn.js
  if (i.commandName === 'stage') return stageDesk.slash(i, ticket, me, eph);   // [DMO change] src/stages.js
  const t = q.getTicket.get(ticket.id);
  switch (i.commandName) {
    case 'claim':
      if (t.user_id === me.id) return eph(OWN_TICKET);   // [DMO change]
      if (t.claimed_by === me.id) return eph('You already have this ticket. Use `/unclaim` to release it.');
      if (t.claimed_by && !o.getBoolean('take_over')) return eph(`Claimed by **${t.claimed_by_name}**. Use \`/claim take_over:True\` to take it over.`);
      await claimTicket(ticket.id, me, { force: true });
      return eph(t.claimed_by ? `✋ You took over from ${t.claimed_by_name}.` : '🙋 Claimed.');
    case 'unclaim':
      if (!t.claimed_by) return eph('This ticket isn\'t claimed.');
      await unclaimTicket(ticket.id, me);
      return eph(`↩️ Released${t.claimed_by !== me.id ? ` (was ${t.claimed_by_name})` : ''}. Anyone on the team can pick it up.`);
    case 'add':
    case 'remove':
      return eph(await changePeople(i.channel, ticket, me, [o.getUser('user', true)], i.commandName === 'add'));
    case 'rename': {
      const subject = o.getString('subject', true).trim();
      await renameTicket(ticket.id, me, subject);
      return eph(`✏️ Renamed to “${subject}”.`);
    }
    case 'priority': {
      const level = o.getString('level', true);
      await setPriority(ticket.id, me, level);
      return eph(`Priority set to ${PRIORITY_ICON[level]} ${level}.`);
    }
    case 'transfer': {
      const raw = o.getString('type', true);
      const type = getType(raw) || getTypes().find((x) => x.name.toLowerCase() === raw.toLowerCase());
      if (!type) return eph('Unknown ticket type — pick one from the list.');
      return handover.command(i, ticket.id, me, type);   // [DMO change] with its handover note
    }
    case 'note':
      addNote(ticket.id, me, o.getString('text', true));
      return eph('📝 Note saved. Staff can see it on the dashboard.');
    case 'snippet': {
      const raw = o.getString('name', true);
      const sn = q.getSnippet.get(Number(raw)) || q.snippetByName.get(raw);
      if (!sn) return eph('No saved reply with that name.');
      return eph(snippetText(ticket.id, me, sn));
    }
  }
  return undefined;
}

client.on(Events.InteractionCreate, async (i) => {
  try {
    const ticket = i.channelId ? openByChannel.get(i.channelId) : null;
    const me = i.user ? { id: i.user.id, name: displayName(i.user), avatar: i.user.displayAvatarURL({ size: 64 }) } : null;
    const eph = (content) => i.reply({ content, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
    const ephWith = (content, ...components) => i.reply({ content, components, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
    const done = (content) => i.update({ content, components: [], allowedMentions: { parse: [] } });
    const notTicket = () => eph('This is not an open ticket channel.');
    const staffOnly = () => eph('Only staff for this ticket type can do that.');

    // Autocomplete for /transfer and /snippet
    if (i.isAutocomplete()) {
      const focused = String(i.options.getFocused() || '').toLowerCase();
      const list = i.commandName === 'transfer'
        ? getTypes().filter((x) => x.name.toLowerCase().includes(focused)).map((x) => ({ name: `${x.emoji && !x.emoji.startsWith('<') ? `${x.emoji} ` : ''}${x.name}`.slice(0, 100), value: String(x.id) }))
        : q.listSnippets.all().filter((x) => x.name.toLowerCase().includes(focused)).map((x) => ({ name: x.name.slice(0, 100), value: String(x.id) }));
      return i.respond(list.slice(0, 25)).catch(() => {});
    }
    if (i.isChatInputCommand()) return handleCommand(i, ticket, me, eph);
    if (!i.customId?.startsWith('ticket:')) return undefined;
    const id = i.customId;

    // ---- Opening tickets (panels) and rating (DMs): anyone ----
    if (id === 'ticket:select' && i.isStringSelectMenu()) {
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
    if (id.startsWith('ticket:open')) {
      // 'ticket:open' (old v1 panels) falls back to the first enabled type.
      const typeId = id.split(':')[2];
      const type = typeId ? getType(typeId) : getTypes().find((t) => t.enabled);
      if (!type || !type.enabled) return eph('This ticket type is no longer available.');
      const blocked = openBlocker(i.user.id, i.guildId);
      if (blocked) return eph(blocked);
      return i.showModal(buildModal(type));
    }
    if (id.startsWith('ticket:modal:')) {
      const type = getType(id.split(':')[2]);
      if (!type || !type.enabled) return eph('This ticket type is no longer available.');
      const answers = questionsFor(type).map((qq, idx) => ({ q: qq.label, a: (i.fields.getTextInputValue(`q${idx}`) || '').trim() }));
      // A form opened before 2.7 still has its Subject box: that answer wins.
      let asked = '';
      try { asked = (i.fields.getTextInputValue('subject') || '').trim(); } catch { /* no Subject box */ }
      return createTicket(i, type, asked || subjectFrom(type, answers), answers, !!asked);
    }
    if (id.startsWith('ticket:rate:')) {
      const [, , tid, n] = id.split(':');
      const stars = Math.min(5, Math.max(1, Number(n)));
      if (q.rate.run(stars, Date.now(), Number(tid), i.user.id).changes > 0) {
        emit('ticket.updated', Number(tid));
        if (stars <= ratingComment.LOW) return ratingComment.ask(i, Number(tid), stars);   // [DMO change] asks what went wrong
        return done(`Thanks! You rated this ticket ${'★'.repeat(stars)}${'☆'.repeat(5 - stars)}.`);
      }
      return done('This ticket has already been rated.');
    }
    if (id.startsWith('ticket:rc:')) return ratingComment.interaction(i);   // [DMO change] the opener saying what went wrong (DMs)

    // ---- Inside a ticket ----
    if (id.startsWith('ticket:cr:')) return closeReq.button(i, me);   // [DMO change] the opener answering a close request
    if (!ticket) return notTicket();
    const t = q.getTicket.get(ticket.id);

    // Close: staff or the opener.
    if (id === 'ticket:close' || id.startsWith('ticket:closemodal:')) {
      if (!canHandle(i.member, ticket) && i.user.id !== ticket.userId) return staffOnly();
      if (id === 'ticket:close') return i.showModal(reasonModal(ticket.id));
      const reason = (i.fields.getTextInputValue('reason') || '').trim() || null;
      await eph('Closing…');
      return closeTicket(ticket.id, me, reason);
    }

    // Everything else: staff who handle this ticket type.
    if (!canHandle(i.member, ticket)) return staffOnly();
    if (id.startsWith('ticket:m:handover:')) return handover.submit(i, ticket.id, me);   // [DMO change] the handover note's form, sent

    switch (id) {
      // Claim toggles: claim if free, release if yours, offer a take-over if someone else's.
      case 'ticket:claim':
        if (t.user_id === me.id) return eph(OWN_TICKET);   // [DMO change]
        if (!t.claimed_by) return eph((await claimTicket(ticket.id, me)) ? '🙋 You claimed this ticket. Click **Claim / Release** again to release it.' : 'Someone claimed it a moment ago.');
        if (t.claimed_by === me.id) { await unclaimTicket(ticket.id, me); return eph('↩️ Released. Anyone on the team can pick it up.'); }
        return ephWith(`Claimed by **${t.claimed_by_name}**.`, row(btn('ticket:takeover', 'Take over', '✋', ButtonStyle.Danger)));
      case 'ticket:takeover':
        if (t.user_id === me.id) return eph(OWN_TICKET);   // [DMO change]
        await claimTicket(ticket.id, me, { force: true });
        return done('✋ You took over this ticket.');

      case 'ticket:act:prio':
        return ephWith('Set the priority:', row(new StringSelectMenuBuilder().setCustomId('ticket:set:prio').addOptions(
          PRIORITIES.map((p) => ({ label: `${p[0].toUpperCase()}${p.slice(1)}`, value: p, emoji: { name: PRIORITY_ICON[p] }, default: p === t.priority })))));
      case 'ticket:act:rename':
        return i.showModal(textModal('ticket:m:rename', 'Rename ticket', 'Subject', { value: t.subject, max: 100, style: TextInputStyle.Short }));
      case 'ticket:act:transfer': {   // [DMO change] the prompt warns they may lose access
        const others = getTypes().filter((x) => x.id !== t.type_id).slice(0, 25);
        if (!others.length) return eph('There is no other ticket type to move this to.');
        return ephWith('Move this ticket to another type (its team gets access and is pinged). You may lose access to it after moving it.', row(new StringSelectMenuBuilder().setCustomId('ticket:set:transfer')
          .setPlaceholder('Ticket type').addOptions(others.map((x) => ({
            label: x.name.slice(0, 100), value: String(x.id), ...(x.description ? { description: x.description.slice(0, 100) } : {}),
            ...(x.emoji && !x.emoji.startsWith('<') ? { emoji: { name: x.emoji } } : {}),
          })))));
      }
      case 'ticket:act:people':
        return ephWith('Give someone access to this ticket, or take it away:',
          row(new UserSelectMenuBuilder().setCustomId('ticket:set:add').setPlaceholder('➕ Add people').setMaxValues(10)),
          row(new UserSelectMenuBuilder().setCustomId('ticket:set:remove').setPlaceholder('➖ Remove people').setMaxValues(10)));
      case 'ticket:act:note':
        return i.showModal(textModal('ticket:m:note', 'Internal note', 'Only staff see this, on the dashboard'));
      case 'ticket:act:snippet': {
        const list = q.listSnippets.all();
        if (!list.length) return eph('No saved replies yet. Add them on the dashboard → Settings → Saved replies.');
        return ephWith(list.length > 25 ? 'Pick a saved reply (first 25 shown). Only you will see it, to copy and send yourself:' : 'Pick a saved reply. Only you will see it, to copy and send yourself:',
          row(new StringSelectMenuBuilder().setCustomId('ticket:set:snippet').setPlaceholder('Saved reply').addOptions(list.slice(0, 25).map((x) => ({
            label: x.name.slice(0, 100), value: String(x.id), description: x.content.replace(/\s+/g, ' ').slice(0, 100),
          })))));
      }

      case 'ticket:set:prio':
        await setPriority(ticket.id, me, i.values[0]);
        return done(`Priority set to ${PRIORITY_ICON[i.values[0]]} ${i.values[0]}.`);
      case 'ticket:set:transfer':
        return handover.form(i, ticket.id);   // [DMO change] the handover note's form, then the move
      case 'ticket:set:snippet': {
        const sn = q.getSnippet.get(Number(i.values[0]));
        if (!sn) return done('That saved reply no longer exists.');
        return done(snippetText(ticket.id, me, sn));
      }
      case 'ticket:set:add':
      case 'ticket:set:remove':
        return done(await changePeople(i.channel, ticket, me, [...i.users.values()], id === 'ticket:set:add'));

      case 'ticket:m:rename': {
        const subject = i.fields.getTextInputValue('text').trim();
        if (!subject) return eph('The subject can\'t be empty.');
        await renameTicket(ticket.id, me, subject);
        return eph(`✏️ Renamed to “${subject}”.`);
      }
      case 'ticket:m:note':
        addNote(ticket.id, me, i.fields.getTextInputValue('text').trim());
        return eph('📝 Note saved. Staff can see it on the dashboard.');
      default:
        return undefined;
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

// For the dashboard's System tab.
const health = () => ({
  ready: client.isReady(), ping: client.isReady() ? client.ws.ping : null, tag: client.user?.tag || null,
  guild: guild()?.name || null, members: guild()?.memberCount ?? null, openTickets: openByChannel.size, error: module.exports.status.error,
});

module.exports = {
  client, health, remindUnanswered, channelName, REPLY_MAX,
  status: { error: null }, // last Discord login error, shown on the dashboard
  start: () => client.login(cfg.token),
  isReady: () => client.isReady(),
  openByChannel, ticketControls, openingMessage, buildModal, subjectFrom, brandName, getAccess, claimTicket, unclaimTicket, closeTicket, sendFromWeb, addNote,
  setPriority, renameTicket, transferTicket, lookupUser, reopenTicket, ticketPeople, setPerson, ticketHandlers, assignTicket, tagTicket,
  searchMembers, guildMeta, postPanel, updatePanel, deletePanel, refreshPanels, listPanels, buildPanel,
  sweepDue: targets.sweepDue,   // [DMO change] reply targets (src/targets.js)
  askToClose: closeReq.ask, withdrawCloseRequest: closeReq.withdraw, closeRequestButton: closeReq.button,   // [DMO change] close requests (src/closerequest.js)
  setTurn: (ticketId, staff, turn) => turns.set(ticketId, staff, turn), sweepInactive,   // [DMO change] src/turn.js; the sweep, for its tests
  setPanelNotice: notices.set, sweepNotices: notices.sweep,   // [DMO change] known issue notices (src/notice.js)
  setStage: stageDesk.setStage,   // [DMO change] stages (src/stages.js)
};
