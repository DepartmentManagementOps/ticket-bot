// Who can handle which tickets.
//
// - Admin: has Manage Server. Can edit ticket types and panels, and sees every ticket.
// - Head staff: has the head staff role (dashboard → Settings → General). Sees and handles every ticket.
// - Type staff: has one of a ticket type's roles, is one of its named people, or matches its roster rule (rank,
//   roster or department on the DMO Roster, see src/roster.js). Handles tickets of that type only.
// - Everyone else: sees only their own tickets (read-only transcripts on the dashboard).
// An HQ office desk narrows this to the ticket types given to that office (access.only, a Set of type IDs; src/hq.js).
const settings = require('./settings');
const { getTypes, getType } = require('./db');
const roster = require('./roster');

const NONE = Object.freeze({ admin: false, all: false, roleIds: [], userId: null });

function fromMember(member, manageGuildFlag) {
  if (!member) return NONE;
  const admin = member.permissions.has(manageGuildFlag);
  const roleIds = [...member.roles.cache.keys()];
  const staffRoleId = settings.get().staffRoleId;
  return { admin, all: admin || (!!staffRoleId && roleIds.includes(staffRoleId)), roleIds, userId: member.id };
}

const handles = (access, type) => type.role_ids.some((r) => access.roleIds.includes(r))
  || (!!access.userId && (type.user_ids.includes(access.userId) || roster.matches(type.roster_rule, access.userId)));

// Ticket type ids this access may handle, or null meaning "all".
function typeIds(access) {
  if (access.only) return [...access.only];
  if (access.all) return null;
  return getTypes().filter((t) => handles(access, t)).map((t) => t.id);
}

const isStaff = (access) => access.all || typeIds(access).length > 0;

function canHandle(access, ticket) {
  if (access.only) return access.only.has(Number(ticket.type_id));
  if (access.all) return true;
  const type = getType(ticket.type_id);
  return !!type && handles(access, type);
}

module.exports = { NONE, fromMember, typeIds, isStaff, canHandle };
