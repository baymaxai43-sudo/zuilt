import { withAnonContext, withUserContext, type Sql, type Tx, type UserActor } from '@zuilt/db';
import { AppError } from '@zuilt/errors';
import { mapDbErrors, workspaceError } from './errors';
import {
  type AcceptInvitationInput,
  type ChangeMemberRoleInput,
  type CreateInvitationInput,
  type CreateWorkspaceInput,
  type DeleteWorkspaceInput,
  type RenameWorkspaceInput,
  type TransferOwnershipInput,
  type WorkspaceRole,
} from './schemas';
import {
  generateInvitationToken,
  hashInvitationToken,
  isWellFormedInvitationToken,
} from './tokens';

/**
 * Workspace, membership, invitation and onboarding services.
 *
 * Every user-facing operation runs inside `withUserContext` (role `authenticated`,
 * verified user id in the JWT claims), so Postgres RLS and the private.* helpers
 * decide what the caller may see or change. These functions add input validation
 * and typed errors; they never widen access.
 */

export const INVITATION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export interface Membership {
  workspaceId: string;
  name: string;
  slug: string;
  role: WorkspaceRole;
  joinedAt: string;
}

export interface AccountState {
  user: { id: string; email: string | null; displayName: string | null };
  onboarding: { cvStatus: 'pending' | 'skipped' | 'uploaded'; completedAt: string | null };
  memberships: Membership[];
  /** No membership yet: must create or join a workspace before entering the app. */
  needsWorkspace: boolean;
  /** Has a workspace but has not finished (or skipped) the onboarding steps. */
  needsOnboarding: boolean;
}

export interface PendingInvitation {
  id: string;
  workspaceId: string;
  workspaceName: string;
  role: WorkspaceRole;
  expiresAt: string;
  invitedByName: string | null;
}

export interface InvitationSummary {
  id: string;
  email: string;
  role: WorkspaceRole;
  expiresAt: string;
  createdAt: string;
}

export interface CreatedInvitation extends InvitationSummary {
  workspaceId: string;
  /** Plaintext token. Returned exactly once; only its hash is stored. */
  token: string;
}

export type InvitationStatus = 'pending' | 'expired' | 'accepted' | 'revoked';

export interface InvitationPreview {
  workspaceName: string;
  email: string;
  role: WorkspaceRole;
  status: InvitationStatus;
  expiresAt: string;
  invitedByName: string | null;
}

const iso = (value: Date | string | null): string | null =>
  value === null ? null : new Date(value).toISOString();

async function loadMemberships(tx: Tx): Promise<Membership[]> {
  const rows = await tx<
    { workspace_id: string; name: string; slug: string; role: WorkspaceRole; joined_at: Date }[]
  >`
    select w.id as workspace_id, w.name, w.slug::text as slug, m.role, m.created_at as joined_at
    from public.workspace_members m
    join public.workspaces w on w.id = m.workspace_id
    where m.user_id = auth.uid()
    order by m.created_at asc, w.name asc
  `;
  return rows.map((r) => ({
    workspaceId: r.workspace_id,
    name: r.name,
    slug: r.slug,
    role: r.role,
    joinedAt: iso(r.joined_at)!,
  }));
}

/** Who the caller is, which workspaces they belong to, and where onboarding stands. */
export function getAccountState(sql: Sql, actor: UserActor): Promise<AccountState> {
  return withUserContext(sql, actor, async (tx) => {
    const [row] = await tx<
      {
        id: string;
        email: string | null;
        display_name: string | null;
        onboarding_cv_status: AccountState['onboarding']['cvStatus'];
        onboarding_completed_at: Date | null;
      }[]
    >`
      select u.id, u.email::text as email, p.display_name, p.onboarding_cv_status,
             p.onboarding_completed_at
      from public.users u
      join public.user_profiles p on p.user_id = u.id
      where u.id = auth.uid()
    `;
    if (!row) {
      // A verified Supabase user without an app row means the auth.users triggers are
      // missing (migration not applied). Never silently create access.
      throw new AppError('INTERNAL_ERROR', 'Account record missing for authenticated user', {
        expose: false,
      });
    }
    const memberships = await loadMemberships(tx);
    const completedAt = iso(row.onboarding_completed_at);
    return {
      user: { id: row.id, email: row.email, displayName: row.display_name },
      onboarding: { cvStatus: row.onboarding_cv_status, completedAt },
      memberships,
      needsWorkspace: memberships.length === 0,
      needsOnboarding: memberships.length > 0 && completedAt === null,
    };
  });
}

export function listMemberships(sql: Sql, actor: UserActor): Promise<Membership[]> {
  return withUserContext(sql, actor, loadMemberships);
}

/**
 * Server-side membership check used by every workspace-scoped API route.
 * Non-members get NOT_FOUND (existence is not revealed); members whose role is not
 * in `roles` get FORBIDDEN.
 */
export async function requireMembership(
  sql: Sql,
  actor: UserActor,
  workspaceId: string,
  roles?: readonly WorkspaceRole[],
): Promise<Membership> {
  const membership = await withUserContext(sql, actor, async (tx) => {
    const memberships = await tx<
      { workspace_id: string; name: string; slug: string; role: WorkspaceRole; joined_at: Date }[]
    >`
      select w.id as workspace_id, w.name, w.slug::text as slug, m.role, m.created_at as joined_at
      from public.workspace_members m
      join public.workspaces w on w.id = m.workspace_id
      where m.workspace_id = ${workspaceId} and m.user_id = auth.uid()
    `;
    return memberships[0];
  });
  if (!membership) throw workspaceError('workspace_not_found');
  if (roles && !roles.includes(membership.role)) throw workspaceError('forbidden');
  return {
    workspaceId: membership.workspace_id,
    name: membership.name,
    slug: membership.slug,
    role: membership.role,
    joinedAt: iso(membership.joined_at)!,
  };
}

export async function createWorkspace(
  sql: Sql,
  actor: UserActor,
  input: CreateWorkspaceInput,
): Promise<Membership> {
  const row = await mapDbErrors(
    withUserContext(sql, actor, async (tx) => {
      const [created] = await tx<
        { id: string; name: string; slug: string; role: WorkspaceRole; created_at: Date }[]
      >`select * from private.create_workspace(${input.name})`;
      return created!;
    }),
  );
  return {
    workspaceId: row.id,
    name: row.name,
    slug: row.slug,
    role: row.role,
    joinedAt: iso(row.created_at)!,
  };
}

export async function createInvitation(
  sql: Sql,
  actor: UserActor,
  workspaceId: string,
  input: CreateInvitationInput,
  options: { now?: Date; ttlMs?: number } = {},
): Promise<CreatedInvitation> {
  const { token, hash } = generateInvitationToken();
  const expiresAt = new Date(
    (options.now ?? new Date()).getTime() + (options.ttlMs ?? INVITATION_TTL_MS),
  );
  const row = await mapDbErrors(
    withUserContext(sql, actor, async (tx) => {
      const [created] = await tx<
        {
          id: string;
          workspace_id: string;
          email: string;
          role: WorkspaceRole;
          expires_at: Date;
          created_at: Date;
        }[]
      >`
        select * from private.create_workspace_invitation(
          ${workspaceId}, ${input.email}, ${input.role}::public.workspace_role, ${hash}, ${expiresAt}
        )
      `;
      return created!;
    }),
  );
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    email: row.email,
    role: row.role,
    expiresAt: iso(row.expires_at)!,
    createdAt: iso(row.created_at)!,
    token,
  };
}

/** Open (not accepted, not revoked, not expired) invitations. Owners and admins only. */
export async function listOpenInvitations(
  sql: Sql,
  actor: UserActor,
  workspaceId: string,
): Promise<InvitationSummary[]> {
  await requireMembership(sql, actor, workspaceId, ['owner', 'admin']);
  return withUserContext(sql, actor, async (tx) => {
    const rows = await tx<
      { id: string; email: string; role: WorkspaceRole; expires_at: Date; created_at: Date }[]
    >`
      select id, email::text as email, role, expires_at, created_at
      from public.workspace_invitations
      where workspace_id = ${workspaceId}
        and accepted_at is null and revoked_at is null and expires_at > now()
      order by created_at desc
    `;
    return rows.map((r) => ({
      id: r.id,
      email: r.email,
      role: r.role,
      expiresAt: iso(r.expires_at)!,
      createdAt: iso(r.created_at)!,
    }));
  });
}

export async function revokeInvitation(
  sql: Sql,
  actor: UserActor,
  workspaceId: string,
  invitationId: string,
): Promise<void> {
  await requireMembership(sql, actor, workspaceId, ['owner', 'admin']);
  await mapDbErrors(
    withUserContext(sql, actor, async (tx) => {
      const [inv] = await tx<{ workspace_id: string }[]>`
        select workspace_id from public.workspace_invitations where id = ${invitationId}
      `;
      // An invitation of another workspace is "not found" from this route's point of view.
      if (!inv || inv.workspace_id !== workspaceId) throw workspaceError('invitation_not_found');
      await tx`select private.revoke_workspace_invitation(${invitationId})`;
    }),
  );
}

/** Public preview for an invitation link. Runs as `anon`; unknown tokens -> NOT_FOUND. */
export async function previewInvitation(sql: Sql, token: string): Promise<InvitationPreview> {
  if (!isWellFormedInvitationToken(token)) throw workspaceError('invitation_not_found');
  const hash = hashInvitationToken(token);
  const row = await withAnonContext(sql, async (tx) => {
    const rows = await tx<
      {
        workspace_name: string;
        email: string;
        role: WorkspaceRole;
        status: InvitationStatus;
        expires_at: Date;
        invited_by_name: string | null;
      }[]
    >`select * from private.get_invitation_preview(${hash})`;
    return rows[0];
  });
  if (!row) throw workspaceError('invitation_not_found');
  return {
    workspaceName: row.workspace_name,
    email: row.email,
    role: row.role,
    status: row.status,
    expiresAt: iso(row.expires_at)!,
    invitedByName: row.invited_by_name,
  };
}

/** Accept by link token, or by id from the caller's own pending list. Returns the membership. */
export async function acceptInvitation(
  sql: Sql,
  actor: UserActor,
  input: AcceptInvitationInput,
): Promise<Membership> {
  let workspaceId: string;
  if ('token' in input) {
    if (!isWellFormedInvitationToken(input.token)) throw workspaceError('invitation_not_found');
    const hash = hashInvitationToken(input.token);
    workspaceId = await mapDbErrors(
      withUserContext(sql, actor, async (tx) => {
        const [r] = await tx<{ workspace_id: string }[]>`
          select private.accept_workspace_invitation(${hash}) as workspace_id
        `;
        return r!.workspace_id;
      }),
    );
  } else {
    workspaceId = await mapDbErrors(
      withUserContext(sql, actor, async (tx) => {
        const [r] = await tx<{ workspace_id: string }[]>`
          select private.accept_workspace_invitation_by_id(${input.invitationId}) as workspace_id
        `;
        return r!.workspace_id;
      }),
    );
  }
  return requireMembership(sql, actor, workspaceId);
}

/** Open invitations addressed to the caller's confirmed email address. */
export function listMyInvitations(sql: Sql, actor: UserActor): Promise<PendingInvitation[]> {
  return withUserContext(sql, actor, async (tx) => {
    const rows = await tx<
      {
        id: string;
        workspace_id: string;
        workspace_name: string;
        role: WorkspaceRole;
        expires_at: Date;
        invited_by_name: string | null;
      }[]
    >`select * from private.list_my_invitations()`;
    return rows.map((r) => ({
      id: r.id,
      workspaceId: r.workspace_id,
      workspaceName: r.workspace_name,
      role: r.role,
      expiresAt: iso(r.expires_at)!,
      invitedByName: r.invited_by_name,
    }));
  });
}

/**
 * Onboarding step stub: the user skips CV upload (CV library arrives in M4).
 * Requires a workspace first, matching the onboarding order in spec §5.
 */
export async function skipCvOnboarding(sql: Sql, actor: UserActor): Promise<AccountState> {
  return finishCvOnboarding(sql, actor, 'skip');
}

/**
 * Finish the onboarding CV step (spec §5 step 7): skip it, or record that a CV was
 * uploaded. `uploaded` is accepted only when the caller really has an uploaded CV
 * version (checked under RLS, M4 tables).
 */
export async function finishCvOnboarding(
  sql: Sql,
  actor: UserActor,
  action: 'skip' | 'uploaded',
): Promise<AccountState> {
  const state = await getAccountState(sql, actor);
  if (action === 'uploaded') {
    const [row] = await withUserContext(
      sql,
      actor,
      (tx) => tx<{ n: number }[]>`
      select count(*)::int as n from public.cv_versions
      where created_by = auth.uid() and upload_status = 'uploaded'`,
    );
    if (!row || row.n === 0) {
      throw new AppError('CONFLICT', 'Upload a CV first, or skip this step.', {
        details: { reason: 'cv_not_uploaded' },
      });
    }
    if (state.onboarding.completedAt === null) {
      await withUserContext(sql, actor, async (tx) => {
        await tx`
          update public.user_profiles
             set onboarding_cv_status = 'uploaded', onboarding_completed_at = now()
           where user_id = auth.uid()`;
      });
    }
    return getAccountState(sql, actor);
  }
  if (state.needsWorkspace) {
    throw new AppError('CONFLICT', 'Create or join a workspace first.', {
      details: { reason: 'workspace_required' },
    });
  }
  if (state.onboarding.completedAt === null) {
    await withUserContext(sql, actor, async (tx) => {
      await tx`
        update public.user_profiles
           set onboarding_cv_status = case when onboarding_cv_status = 'pending' then 'skipped'
                                           else onboarding_cv_status end,
               onboarding_completed_at = now()
         where user_id = auth.uid()
      `;
    });
  }
  return getAccountState(sql, actor);
}

// ---- M3: workspace management ------------------------------------------------

export interface WorkspaceMember {
  userId: string;
  email: string | null;
  displayName: string | null;
  role: WorkspaceRole;
  joinedAt: string;
}

export interface WorkspaceDetails {
  id: string;
  name: string;
  slug: string;
  createdAt: string;
  updatedAt: string;
}

const ROLE_RANK: Record<WorkspaceRole, number> = { owner: 0, admin: 1, member: 2 };

/** Members of a workspace the caller belongs to (any role). Non-members -> NOT_FOUND. */
export async function listMembers(
  sql: Sql,
  actor: UserActor,
  workspaceId: string,
): Promise<WorkspaceMember[]> {
  await requireMembership(sql, actor, workspaceId);
  const rows = await withUserContext(
    sql,
    actor,
    (tx) =>
      tx<
        {
          user_id: string;
          email: string | null;
          display_name: string | null;
          role: WorkspaceRole;
          joined_at: Date;
        }[]
      >`
      select m.user_id, u.email::text as email, p.display_name, m.role, m.created_at as joined_at
      from public.workspace_members m
      left join public.users u on u.id = m.user_id
      left join public.user_profiles p on p.user_id = m.user_id
      where m.workspace_id = ${workspaceId}
      order by m.created_at asc
    `,
  );
  return rows
    .map((r) => ({
      userId: r.user_id,
      email: r.email,
      displayName: r.display_name,
      role: r.role,
      joinedAt: iso(r.joined_at)!,
    }))
    .sort((a, b) => ROLE_RANK[a.role] - ROLE_RANK[b.role]);
}

/** Workspace record (name, slug, timestamps) for a workspace the caller belongs to. */
export async function getWorkspaceDetails(
  sql: Sql,
  actor: UserActor,
  workspaceId: string,
): Promise<WorkspaceDetails> {
  await requireMembership(sql, actor, workspaceId);
  const [row] = await withUserContext(
    sql,
    actor,
    (tx) =>
      tx<{ id: string; name: string; slug: string; created_at: Date; updated_at: Date }[]>`
      select id, name, slug::text as slug, created_at, updated_at
      from public.workspaces where id = ${workspaceId}
    `,
  );
  if (!row) throw workspaceError('workspace_not_found');
  return {
    id: row.id,
    name: row.name,
    slug: row.slug,
    createdAt: iso(row.created_at)!,
    updatedAt: iso(row.updated_at)!,
  };
}

export async function renameWorkspace(
  sql: Sql,
  actor: UserActor,
  workspaceId: string,
  input: RenameWorkspaceInput,
): Promise<WorkspaceDetails> {
  await requireMembership(sql, actor, workspaceId, ['owner', 'admin']);
  await mapDbErrors(
    withUserContext(
      sql,
      actor,
      (tx) => tx`select * from private.rename_workspace(${workspaceId}, ${input.name})`,
    ),
  );
  return getWorkspaceDetails(sql, actor, workspaceId);
}

export async function deleteWorkspace(
  sql: Sql,
  actor: UserActor,
  workspaceId: string,
  input: DeleteWorkspaceInput,
): Promise<void> {
  await requireMembership(sql, actor, workspaceId, ['owner']);
  await mapDbErrors(
    withUserContext(
      sql,
      actor,
      (tx) => tx`select private.delete_workspace(${workspaceId}, ${input.confirmName})`,
    ),
  );
}

export async function changeMemberRole(
  sql: Sql,
  actor: UserActor,
  workspaceId: string,
  userId: string,
  input: ChangeMemberRoleInput,
): Promise<WorkspaceMember> {
  await requireMembership(sql, actor, workspaceId, ['owner', 'admin']);
  await mapDbErrors(
    withUserContext(
      sql,
      actor,
      (tx) =>
        tx`select private.change_workspace_member_role(${workspaceId}, ${userId}, ${input.role}::public.workspace_role)`,
    ),
  );
  const member = (await listMembers(sql, actor, workspaceId)).find((m) => m.userId === userId);
  if (!member) throw workspaceError('member_not_found');
  return member;
}

export async function removeMember(
  sql: Sql,
  actor: UserActor,
  workspaceId: string,
  userId: string,
): Promise<void> {
  await requireMembership(sql, actor, workspaceId, ['owner', 'admin']);
  await mapDbErrors(
    withUserContext(
      sql,
      actor,
      (tx) => tx`select private.remove_workspace_member(${workspaceId}, ${userId})`,
    ),
  );
}

export async function leaveWorkspace(
  sql: Sql,
  actor: UserActor,
  workspaceId: string,
): Promise<void> {
  await requireMembership(sql, actor, workspaceId);
  await mapDbErrors(
    withUserContext(sql, actor, (tx) => tx`select private.leave_workspace(${workspaceId})`),
  );
}

export async function transferOwnership(
  sql: Sql,
  actor: UserActor,
  workspaceId: string,
  input: TransferOwnershipInput,
): Promise<WorkspaceMember[]> {
  await requireMembership(sql, actor, workspaceId, ['owner']);
  await mapDbErrors(
    withUserContext(
      sql,
      actor,
      (tx) => tx`select private.transfer_workspace_ownership(${workspaceId}, ${input.userId})`,
    ),
  );
  return listMembers(sql, actor, workspaceId);
}
