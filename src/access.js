// Who can handle which tickets.
//
// - Admin: has Manage Server. Can edit ticket types and panels, and sees every ticket.
// - Head staff: has the head staff role (Settings → General, or /setup → General). Sees and handles every ticket.
// - Type staff: has one of a ticket type's roles. Sees and handles tickets of that type only.
// - Everyone else: sees only their own tickets (read-only transcripts on the dashboard).
const settings = require('./settings');
const { getTypes, getType } = require('./db');

const NONE = Object.freeze({ admin: false, all: false, roleIds: [] });

function fromMember(member, manageGuildFlag) {
  if (!member) return NONE;
  const admin = member.permissions.has(manageGuildFlag);
  const roleIds = [...member.roles.cache.keys()];
  const staffRoleId = settings.get().staffRoleId;
  return { admin, all: admin || (!!staffRoleId && roleIds.includes(staffRoleId)), roleIds };
}

// Ticket type ids this access may handle, or null meaning "all".
function typeIds(access) {
  if (access.all) return null;
  return getTypes().filter((t) => t.role_ids.some((r) => access.roleIds.includes(r))).map((t) => t.id);
}

const isStaff = (access) => access.all || typeIds(access).length > 0;

function canHandle(access, ticket) {
  if (access.all) return true;
  const type = getType(ticket.type_id);
  return !!type && type.role_ids.some((r) => access.roleIds.includes(r));
}

module.exports = { NONE, fromMember, typeIds, isStaff, canHandle };
