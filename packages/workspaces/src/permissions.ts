import type { WorkspaceRole } from './schemas';

/**
 * Role-based permissions for workspace management (spec §16, M3).
 *
 * The database is the authority: the private.* functions in
 * supabase/migrations/20261225200000_workspace_management.sql enforce the same
 * matrix (an integration test checks that both agree for every combination).
 * This module exists so the UI only offers actions the caller may take and the
 * API can answer 403 before touching the database. Browser-side use is purely
 * cosmetic; never rely on it for access control.
 */

export interface WorkspacePermissions {
  /** Rename the workspace, open the settings page's admin sections. */
  canEditSettings: boolean;
  canInvite: boolean;
  /** Change roles of / remove non-owner members. */
  canManageMembers: boolean;
  /** Grant ownership, change an owner's role, remove another owner. */
  canManageOwners: boolean;
  canTransferOwnership: boolean;
  canDeleteWorkspace: boolean;
}

export function permissionsFor(role: WorkspaceRole): WorkspacePermissions {
  const owner = role === 'owner';
  const manager = owner || role === 'admin';
  return {
    canEditSettings: manager,
    canInvite: manager,
    canManageMembers: manager,
    canManageOwners: owner,
    canTransferOwnership: owner,
    canDeleteWorkspace: owner,
  };
}

/**
 * May `caller` set `target`'s role to `next`? `ownerCount` is the workspace's
 * current number of owners. Returns the refusal reason, or null when allowed.
 */
export function roleChangeRefusal(args: {
  caller: WorkspaceRole;
  target: WorkspaceRole;
  next: WorkspaceRole;
  ownerCount: number;
}): 'forbidden' | 'last_owner' | null {
  const { caller, target, next, ownerCount } = args;
  if (caller === 'member') return 'forbidden';
  if (caller !== 'owner' && (target === 'owner' || next === 'owner')) return 'forbidden';
  if (target === next) return null;
  if (target === 'owner' && ownerCount <= 1) return 'last_owner';
  return null;
}

/** May `caller` remove `target` (someone else) from the workspace? */
export function removalRefusal(args: {
  caller: WorkspaceRole;
  target: WorkspaceRole;
  isSelf: boolean;
  ownerCount: number;
}): 'forbidden' | 'cannot_remove_self' | 'last_owner' | null {
  const { caller, target, isSelf, ownerCount } = args;
  if (caller === 'member') return 'forbidden';
  if (isSelf) return 'cannot_remove_self';
  if (target === 'owner' && caller !== 'owner') return 'forbidden';
  if (target === 'owner' && ownerCount <= 1) return 'last_owner';
  return null;
}

/** May a member with `role` leave? */
export function leaveRefusal(role: WorkspaceRole, ownerCount: number): 'last_owner' | null {
  return role === 'owner' && ownerCount <= 1 ? 'last_owner' : null;
}

/** Roles `caller` may assign to a member whose current role is `target`. */
export function assignableRoles(caller: WorkspaceRole, target: WorkspaceRole): WorkspaceRole[] {
  if (caller === 'owner') return ['owner', 'admin', 'member'];
  if (caller === 'admin' && target !== 'owner') return ['admin', 'member'];
  return [];
}
