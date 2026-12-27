// Single source of truth for executable RBAC permissions & venue scoping.
// IMPORTANT:
// - senior_master NEVER inherits lpr permissions automatically (Master 5.1).
// - moderator and investor NEVER get implicit global rights (Master 5.2, 5.7).
// - secrets:view is denied to EVERY role including owner (Master 31.7).

export class HttpError extends Error {
  constructor(status, code, message, extra = null) {
    super(message || code);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

export const ROLES = Object.freeze([
  'owner',
  'lpr',
  'moderator',
  'investor',
  'senior_master',
  'master',
]);

export const ASSIGNABLE_PERMISSIONS = Object.freeze([
  'overview:read',
  'venues:read',
  'venues:manage',
  'analytics:read',
  'techcards:read',
  'techcards:write',
  'shifts:read',
  'shifts:write',
  'shifts:close',
  'transfers:escalate',
  'hookahs:log_for_others',
  'cancellations:decide',
  'employees:read_directory',
  'employees:manage',
  'lpr:approve',
  'candidates:decide',
  'audit:read',
  'chat:global',
  'chat:masters',
  'chat:lpr',
  'chat:venue',
]);

const ROLE_DEFAULT_PERMS = Object.freeze({
  owner: new Set([
    'overview:read',
    'venues:read',
    'venues:manage',
    'venues:photo',
    'analytics:read',
    'techcards:read',
    'techcards:write',
    'shifts:read',
    'shifts:write',
    'shifts:close',
    'transfers:execute',
    'transfers:request',
    'transfers:decide',
    'transfers:escalate',
    'hookahs:log_self',
    'hookahs:log_for_others',
    'cancellations:request',
    'cancellations:decide',
    'employees:read_directory',
    'employees:manage',
    'employees:edit_own_photo',
    'lpr:request',
    'lpr:assign_direct',
    'lpr:approve',
    'candidates:decide',
    'audit:read',
    'chat:global',
    'chat:masters',
    'chat:lpr',
    'chat:venue',
  ]),
  lpr: new Set([
    'overview:read',
    'venues:read',
    'venues:photo',
    'analytics:read',
    'techcards:read',
    'techcards:write',
    'shifts:read',
    'shifts:write',
    'shifts:close',
    'transfers:execute',
    'transfers:request',
    'transfers:decide',
    'hookahs:log_self',
    'hookahs:log_for_others',
    'cancellations:request',
    'cancellations:decide',
    'employees:read_directory',
    'employees:edit_own_photo',
    'lpr:request',
    'audit:read',
    'chat:global',
    'chat:lpr',
    'chat:venue',
  ]),
  // Moderator only receives explicitly assigned permissions from users.permissions_json.
  moderator: new Set([
    'employees:edit_own_photo',
    'chat:global',
  ]),
  // Investor has NO access by default; explicit read permissions & scopes must be assigned.
  investor: new Set([
    'employees:edit_own_photo',
  ]),
  // Senior shift master is strictly an operational shift role — NOT LPR.
  senior_master: new Set([
    'venues:read',
    'analytics:read_self',
    'techcards:read',
    'shifts:read_self',
    'hookahs:log_self',
    'cancellations:request',
    'employees:edit_own_photo',
    'chat:global',
    'chat:masters',
  ]),
  master: new Set([
    'venues:read',
    'analytics:read_self',
    'techcards:read',
    'shifts:read_self',
    'hookahs:log_self',
    'cancellations:request',
    'employees:edit_own_photo',
    'chat:global',
    'chat:masters',
  ]),
});

export function effectivePerms(user) {
  if (!user || !user.active) return new Set();
  const base = ROLE_DEFAULT_PERMS[user.role] || new Set();
  const set = new Set(base);
  for (const p of user.permissions || []) {
    if (ASSIGNABLE_PERMISSIONS.includes(p)) {
      set.add(p);
    }
  }
  // Never grant secret viewing under any circumstance.
  set.delete('secrets:view');
  return set;
}

export function hasPerm(user, perm) {
  if (perm === 'secrets:view') return false;
  return effectivePerms(user).has(perm);
}

export function hasVenueScope(user, venueId) {
  if (!user || !user.active) return false;
  if (user.role === 'owner') return true;
  if (!venueId) return false;
  return Array.isArray(user.venue_ids) && user.venue_ids.includes(venueId);
}

export function isGlobalManager(user) {
  return Boolean(user && user.active && user.role === 'owner');
}

export function isScopedManagerRole(user) {
  return Boolean(user && user.active && ['owner', 'lpr', 'moderator', 'investor'].includes(user.role));
}

export function canViewVenueAnalytics(user, venueId) {
  if (!hasPerm(user, 'analytics:read')) return false;
  return hasVenueScope(user, venueId);
}

export function requireAuth(user) {
  if (!user || !user.active) {
    throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
  }
}

export function requirePerm(user, perm, venueId = null) {
  requireAuth(user);
  if (!hasPerm(user, perm)) {
    throw new HttpError(403, 'FORBIDDEN', `Missing permission: ${perm}`);
  }
  if (venueId !== null && !hasVenueScope(user, venueId)) {
    throw new HttpError(403, 'OUT_OF_SCOPE', 'Venue is outside your access scope');
  }
}
