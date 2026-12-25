/**
 * M3 workspace management against a real Postgres (TEST_DATABASE_URL, a THROWAWAY
 * server; each run creates and drops its own database). Covers role rules,
 * last-owner protection (function checks, row locks and the deferred constraint
 * trigger), isolation after membership changes, and audit logging.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withUserContext, type Sql } from '@zuilt/db';
import { createTestDatabase, insertAuthUser, type TestDatabase } from '@zuilt/db/testing';
import { AppError } from '@zuilt/errors';
import { roleChangeRefusal, removalRefusal, leaveRefusal } from './permissions';
import type { WorkspaceRole } from './schemas';
import {
  acceptInvitation,
  changeMemberRole,
  createInvitation,
  createWorkspace,
  deleteWorkspace,
  getAccountState,
  getWorkspaceDetails,
  leaveWorkspace,
  listMembers,
  removeMember,
  renameWorkspace,
  requireMembership,
  transferOwnership,
} from './service';

const baseUrl = process.env.TEST_DATABASE_URL;

type Actor = { userId: string; email: string };

/** The AppError a promise rejects with, as { code, reason }. */
async function failure(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (error) {
    if (error instanceof AppError) {
      return {
        code: error.code,
        reason: (error.details as { reason?: string } | undefined)?.reason,
      };
    }
    throw error;
  }
  throw new Error('expected the call to fail');
}

describe.skipIf(!baseUrl)('workspace management (TEST_DATABASE_URL)', () => {
  let db: TestDatabase;
  let sql: Sql;
  let seq = 0;

  const as = <T>(a: Actor, fn: Parameters<typeof withUserContext<T>>[2]) =>
    withUserContext(sql, a, fn);

  async function user(label: string): Promise<Actor> {
    const u = await insertAuthUser(sql, { email: `${label}-${++seq}@m3.test` });
    return { userId: u.id, email: u.email };
  }

  async function join(owner: Actor, workspaceId: string, who: Actor, role: 'admin' | 'member') {
    const inv = await createInvitation(sql, owner, workspaceId, { email: who.email, role });
    await acceptInvitation(sql, who, { token: inv.token });
  }

  /** A workspace with one owner, one admin and one member. */
  async function team(name = 'Team') {
    const owner = await user('owner');
    const admin = await user('admin');
    const member = await user('member');
    const ws = (await createWorkspace(sql, owner, { name })).workspaceId;
    await join(owner, ws, admin, 'admin');
    await join(owner, ws, member, 'member');
    return { ws, owner, admin, member };
  }

  async function roleOf(ws: string, a: Actor): Promise<WorkspaceRole | null> {
    const [row] = await sql<{ role: WorkspaceRole }[]>`
      select role from public.workspace_members where workspace_id = ${ws} and user_id = ${a.userId}
    `;
    return row?.role ?? null;
  }

  async function auditActions(ws: string) {
    return sql<
      { action: string; actor: string; target: string; metadata: Record<string, unknown> }[]
    >`
      select action, actor_user_id::text as actor, target_id as target, metadata
      from public.audit_logs where workspace_id = ${ws} order by id
    `;
  }

  beforeAll(async () => {
    db = await createTestDatabase(baseUrl!, 'mgmt');
    sql = db.sql;
  }, 60_000);

  afterAll(async () => {
    await db?.drop();
  });

  describe('privileges', () => {
    it('new functions are executable by authenticated only; internals by nobody', async () => {
      const rows = await sql<{ fn: string; anon: boolean; authenticated: boolean }[]>`
        select p.oid::regprocedure::text as fn,
               has_function_privilege('anon', p.oid, 'execute') as anon,
               has_function_privilege('authenticated', p.oid, 'execute') as authenticated
        from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'private'
      `;
      const byName = new Map(rows.map((r) => [r.fn.split('(')[0], r]));
      for (const op of [
        'private.rename_workspace',
        'private.delete_workspace',
        'private.change_workspace_member_role',
        'private.remove_workspace_member',
        'private.leave_workspace',
        'private.transfer_workspace_ownership',
      ]) {
        expect(byName.get(op), op).toMatchObject({ anon: false, authenticated: true });
      }
      for (const internal of [
        'private.lock_workspace_for_change',
        'private.count_workspace_owners',
        'private.enforce_workspace_has_owner',
      ]) {
        expect(byName.get(internal), internal).toMatchObject({ anon: false, authenticated: false });
      }
      expect(rows.filter((r) => r.anon).map((r) => r.fn)).toEqual([
        'private.get_invitation_preview(bytea)',
      ]);
    });

    it('API roles still cannot update workspaces or memberships directly', async () => {
      const { ws, owner } = await team();
      for (const stmt of [
        (tx: Parameters<Parameters<typeof as>[1]>[0]) =>
          tx`update public.workspaces set name = 'x' where id = ${ws}`,
        (tx: Parameters<Parameters<typeof as>[1]>[0]) =>
          tx`update public.workspace_members set role = 'member' where workspace_id = ${ws}`,
        (tx: Parameters<Parameters<typeof as>[1]>[0]) =>
          tx`delete from public.workspace_members where workspace_id = ${ws}`,
      ]) {
        await expect(as(owner, stmt)).rejects.toMatchObject({ code: '42501' });
      }
    });
  });

  describe('settings', () => {
    it('owners and admins can rename; members get FORBIDDEN, outsiders NOT_FOUND', async () => {
      const { ws, owner, admin, member } = await team('Before');
      const outsider = await user('outsider');

      const renamed = await renameWorkspace(sql, admin, ws, { name: 'After' });
      expect(renamed.name).toBe('After');
      await renameWorkspace(sql, owner, ws, { name: 'After Again' });

      expect(await failure(renameWorkspace(sql, member, ws, { name: 'Nope' }))).toEqual({
        code: 'FORBIDDEN',
        reason: 'forbidden',
      });
      expect(await failure(renameWorkspace(sql, outsider, ws, { name: 'Nope' }))).toEqual({
        code: 'NOT_FOUND',
        reason: 'workspace_not_found',
      });
      // The database refuses too, independently of the service-layer check.
      await expect(
        as(member, (tx) => tx`select * from private.rename_workspace(${ws}, 'Direct')`),
      ).rejects.toMatchObject({ code: 'ZA403' });
      await expect(
        as(outsider, (tx) => tx`select * from private.rename_workspace(${ws}, 'Direct')`),
      ).rejects.toMatchObject({ code: 'ZA404' });
      await expect(
        as(owner, (tx) => tx`select * from private.rename_workspace(${ws}, '   ')`),
      ).rejects.toMatchObject({ code: 'ZA422' });

      const details = await getWorkspaceDetails(sql, member, ws);
      expect(details.name).toBe('After Again');
      // Slug is stable across renames.
      expect(details.slug).toMatch(/^before-[0-9a-f]{6}$/);

      const audit = (await auditActions(ws)).filter((a) => a.action === 'workspace.renamed');
      expect(audit.map((a) => a.metadata)).toEqual([
        { from: 'Before', to: 'After' },
        { from: 'After', to: 'After Again' },
      ]);
      expect(audit[0]!.actor).toBe(admin.userId);
    });

    it('only owners can delete, with the exact name; deletion removes all access', async () => {
      const { ws, owner, admin, member } = await team('Doomed');
      expect(await failure(deleteWorkspace(sql, admin, ws, { confirmName: 'Doomed' }))).toEqual({
        code: 'FORBIDDEN',
        reason: 'forbidden',
      });
      expect(await failure(deleteWorkspace(sql, owner, ws, { confirmName: 'doomed' }))).toEqual({
        code: 'VALIDATION_ERROR',
        reason: 'workspace_name_mismatch',
      });
      await deleteWorkspace(sql, owner, ws, { confirmName: 'Doomed' });

      for (const a of [owner, admin, member]) {
        expect(await failure(requireMembership(sql, a, ws))).toMatchObject({ code: 'NOT_FOUND' });
        expect((await getAccountState(sql, a)).memberships.map((m) => m.workspaceId)).not.toContain(
          ws,
        );
      }
      const [audit] = await sql<{ workspace_id: string | null; metadata: unknown }[]>`
        select workspace_id, metadata from public.audit_logs
        where action = 'workspace.deleted' and target_id = ${ws}
      `;
      expect(audit).toEqual({
        workspace_id: null,
        metadata: { name: 'Doomed', member_count: 3 },
      });
      const [counts] = await sql<{ members: number; invitations: number }[]>`
        select (select count(*)::int from public.workspace_members where workspace_id = ${ws}) as members,
               (select count(*)::int from public.workspace_invitations where workspace_id = ${ws}) as invitations
      `;
      expect(counts).toEqual({ members: 0, invitations: 0 });
    });
  });

  describe('members', () => {
    it('every member can list members of their own workspace only', async () => {
      const a = await team('A');
      const b = await team('B');
      const list = await listMembers(sql, a.member, a.ws);
      expect(list.map((m) => [m.userId, m.role])).toEqual([
        [a.owner.userId, 'owner'],
        [a.admin.userId, 'admin'],
        [a.member.userId, 'member'],
      ]);
      expect(list[0]!.email).toBe(a.owner.email);
      expect(await failure(listMembers(sql, b.member, a.ws))).toMatchObject({ code: 'NOT_FOUND' });
      // Raw RLS: B's members see no row of A.
      const rows = await as(
        b.owner,
        (tx) => tx`select user_id from public.workspace_members where workspace_id = ${a.ws}`,
      );
      expect(rows).toHaveLength(0);
    });

    it('admins manage non-owners; only owners touch owners or grant ownership', async () => {
      const { ws, owner, admin, member } = await team();
      const admin2 = await user('admin2');
      await join(owner, ws, admin2, 'admin');

      // admin: promote member -> admin -> back to member; demote another admin
      expect((await changeMemberRole(sql, admin, ws, member.userId, { role: 'admin' })).role).toBe(
        'admin',
      );
      await changeMemberRole(sql, admin, ws, member.userId, { role: 'member' });
      await changeMemberRole(sql, admin, ws, admin2.userId, { role: 'member' });
      expect(await roleOf(ws, admin2)).toBe('member');

      // admin cannot grant owner or change the owner's role, and cannot remove the owner
      expect(
        await failure(changeMemberRole(sql, admin, ws, member.userId, { role: 'owner' })),
      ).toEqual({ code: 'FORBIDDEN', reason: 'forbidden' });
      expect(
        await failure(changeMemberRole(sql, admin, ws, owner.userId, { role: 'member' })),
      ).toEqual({ code: 'FORBIDDEN', reason: 'forbidden' });
      expect(await failure(removeMember(sql, admin, ws, owner.userId))).toEqual({
        code: 'FORBIDDEN',
        reason: 'forbidden',
      });

      // members can do none of it
      expect(
        await failure(changeMemberRole(sql, member, ws, admin2.userId, { role: 'admin' })),
      ).toEqual({ code: 'FORBIDDEN', reason: 'forbidden' });
      expect(await failure(removeMember(sql, member, ws, admin2.userId))).toEqual({
        code: 'FORBIDDEN',
        reason: 'forbidden',
      });

      // owner can make a co-owner
      await changeMemberRole(sql, owner, ws, admin.userId, { role: 'owner' });
      expect(await roleOf(ws, admin)).toBe('owner');

      // an unchanged role is a no-op without an audit entry
      const before = (await auditActions(ws)).length;
      await changeMemberRole(sql, owner, ws, admin.userId, { role: 'owner' });
      expect((await auditActions(ws)).length).toBe(before);

      const changes = (await auditActions(ws)).filter(
        (a) => a.action === 'workspace.member_role_changed',
      );
      expect(changes.map((c) => [c.target, c.metadata.from, c.metadata.to])).toEqual([
        [member.userId, 'member', 'admin'],
        [member.userId, 'admin', 'member'],
        [admin2.userId, 'admin', 'member'],
        [admin.userId, 'admin', 'owner'],
      ]);
    });

    it('targets must be members of this workspace (no cross-workspace effects)', async () => {
      const a = await team('A2');
      const b = await team('B2');
      expect(
        await failure(changeMemberRole(sql, a.owner, a.ws, b.member.userId, { role: 'admin' })),
      ).toEqual({ code: 'NOT_FOUND', reason: 'member_not_found' });
      expect(await failure(removeMember(sql, a.owner, a.ws, b.member.userId))).toEqual({
        code: 'NOT_FOUND',
        reason: 'member_not_found',
      });
      expect(
        await failure(transferOwnership(sql, a.owner, a.ws, { userId: b.member.userId })),
      ).toEqual({ code: 'NOT_FOUND', reason: 'member_not_found' });
      // An owner of B cannot act on A even when naming A's members.
      expect(
        await failure(changeMemberRole(sql, b.owner, a.ws, a.member.userId, { role: 'admin' })),
      ).toMatchObject({ code: 'NOT_FOUND', reason: 'workspace_not_found' });
      expect(await roleOf(b.ws, b.member)).toBe('member');
      expect(await roleOf(a.ws, a.member)).toBe('member');
    });

    it('removing a member revokes their access immediately (RLS)', async () => {
      const { ws, owner, admin, member } = await team();
      await removeMember(sql, admin, ws, member.userId);
      expect(await roleOf(ws, member)).toBeNull();
      expect(await failure(listMembers(sql, member, ws))).toMatchObject({ code: 'NOT_FOUND' });
      const visible = await as(
        member,
        (tx) => tx`select id from public.workspaces where id = ${ws}`,
      );
      expect(visible).toHaveLength(0);
      // they no longer see co-members' user rows either
      const users = await as(
        member,
        (tx) => tx`select id from public.users where id = ${owner.userId}`,
      );
      expect(users).toHaveLength(0);

      expect(await failure(removeMember(sql, owner, ws, owner.userId))).toEqual({
        code: 'CONFLICT',
        reason: 'cannot_remove_self',
      });
      const removed = (await auditActions(ws)).find((a) => a.action === 'workspace.member_removed');
      expect(removed).toMatchObject({
        actor: admin.userId,
        target: member.userId,
        metadata: { role: 'member' },
      });
    });

    it('members and admins can leave; the workspace stays for the others', async () => {
      const { ws, owner, admin, member } = await team();
      await leaveWorkspace(sql, member, ws);
      await leaveWorkspace(sql, admin, ws);
      expect((await listMembers(sql, owner, ws)).map((m) => m.userId)).toEqual([owner.userId]);
      expect((await getAccountState(sql, member)).needsWorkspace).toBe(true);
      expect(
        (await auditActions(ws))
          .filter((a) => a.action === 'workspace.member_left')
          .map((a) => [a.actor, a.metadata.role]),
      ).toEqual([
        [member.userId, 'member'],
        [admin.userId, 'admin'],
      ]);
    });
  });

  describe('last-owner protection', () => {
    it('the last owner cannot leave, demote themselves or be demoted', async () => {
      const { ws, owner, admin } = await team();
      expect(await failure(leaveWorkspace(sql, owner, ws))).toEqual({
        code: 'CONFLICT',
        reason: 'last_owner',
      });
      expect(
        await failure(changeMemberRole(sql, owner, ws, owner.userId, { role: 'admin' })),
      ).toEqual({ code: 'CONFLICT', reason: 'last_owner' });
      expect(await roleOf(ws, owner)).toBe('owner');

      // With a co-owner, the original owner may step down or leave.
      await changeMemberRole(sql, owner, ws, admin.userId, { role: 'owner' });
      await changeMemberRole(sql, owner, ws, owner.userId, { role: 'member' });
      expect(await roleOf(ws, owner)).toBe('member');
      expect(
        await failure(changeMemberRole(sql, admin, ws, admin.userId, { role: 'admin' })),
      ).toEqual({ code: 'CONFLICT', reason: 'last_owner' });
    });

    it('a sole owner who is the only member also cannot leave (delete instead)', async () => {
      const solo = await user('solo');
      const ws = (await createWorkspace(sql, solo, { name: 'Solo' })).workspaceId;
      expect(await failure(leaveWorkspace(sql, solo, ws))).toEqual({
        code: 'CONFLICT',
        reason: 'last_owner',
      });
    });

    it('the database invariant holds even for privileged writes (deferred trigger)', async () => {
      const { ws, owner } = await team();
      // Bypasses the functions entirely (superuser connection): still refused at commit.
      await expect(
        sql.begin(
          (tx) => tx`update public.workspace_members set role = 'admin'
                             where workspace_id = ${ws} and user_id = ${owner.userId}`,
        ),
      ).rejects.toMatchObject({ code: 'ZA409', message: 'last_owner' });
      await expect(
        sql.begin(
          (tx) => tx`delete from public.workspace_members
                             where workspace_id = ${ws} and user_id = ${owner.userId}`,
        ),
      ).rejects.toMatchObject({ code: 'ZA409' });
      expect(await roleOf(ws, owner)).toBe('owner');
    });

    it("deleting the last owner's user account is not blocked by the invariant", async () => {
      const { ws, owner } = await team();
      await sql`delete from auth.users where id = ${owner.userId}`;
      const [row] = await sql<{ n: number }[]>`
        select count(*)::int as n from public.workspace_members where workspace_id = ${ws}
      `;
      expect(row!.n).toBe(2); // admin + member remain (ownerless: see docs/deferred.md)
    });

    it('two owners demoting each other at the same time cannot leave the workspace ownerless', async () => {
      const { ws, owner, admin } = await team();
      await changeMemberRole(sql, owner, ws, admin.userId, { role: 'owner' });
      const results = await Promise.allSettled([
        changeMemberRole(sql, owner, ws, admin.userId, { role: 'admin' }),
        changeMemberRole(sql, admin, ws, owner.userId, { role: 'admin' }),
      ]);
      const fulfilled = results.filter((r) => r.status === 'fulfilled');
      expect(fulfilled).toHaveLength(1);
      const [owners] = await sql<{ n: number }[]>`
        select count(*)::int as n from public.workspace_members
        where workspace_id = ${ws} and role = 'owner'
      `;
      expect(owners!.n).toBe(1);
    });
  });

  describe('ownership transfer', () => {
    it('owner hands over to a member and becomes admin, atomically and audited', async () => {
      const { ws, owner, admin, member } = await team();
      expect(await failure(transferOwnership(sql, admin, ws, { userId: member.userId }))).toEqual({
        code: 'FORBIDDEN',
        reason: 'forbidden',
      });
      expect(await failure(transferOwnership(sql, owner, ws, { userId: owner.userId }))).toEqual({
        code: 'CONFLICT',
        reason: 'cannot_transfer_to_self',
      });

      const members = await transferOwnership(sql, owner, ws, { userId: member.userId });
      // owners first, then by join order
      expect(members.map((m) => [m.userId, m.role])).toEqual([
        [member.userId, 'owner'],
        [owner.userId, 'admin'],
        [admin.userId, 'admin'],
      ]);
      expect(await roleOf(ws, member)).toBe('owner');
      expect(await roleOf(ws, owner)).toBe('admin');

      // the former owner can now leave; the new owner cannot (last owner)
      expect(await failure(leaveWorkspace(sql, member, ws))).toMatchObject({
        reason: 'last_owner',
      });
      await leaveWorkspace(sql, owner, ws);
      expect(await roleOf(ws, owner)).toBeNull();

      const actions = (await auditActions(ws)).map((a) => a.action);
      expect(actions).toContain('workspace.ownership_transferred');
      const transfer = (await auditActions(ws)).find(
        (a) => a.action === 'workspace.ownership_transferred',
      );
      expect(transfer).toMatchObject({
        actor: owner.userId,
        target: member.userId,
        metadata: { from_user: owner.userId, previous_role: 'member' },
      });
    });

    it('refuses a transfer to someone who is already an owner', async () => {
      const { ws, owner, admin } = await team();
      await changeMemberRole(sql, owner, ws, admin.userId, { role: 'owner' });
      expect(await failure(transferOwnership(sql, owner, ws, { userId: admin.userId }))).toEqual({
        code: 'CONFLICT',
        reason: 'already_owner',
      });
    });
  });

  describe('permission module agrees with the database', () => {
    const roles: WorkspaceRole[] = ['owner', 'admin', 'member'];

    it('role changes: every caller x target x new-role combination', async () => {
      for (const caller of roles) {
        for (const target of roles) {
          for (const next of roles) {
            // Workspace with: the caller in `caller`'s role, a target in `target`'s role,
            // and a separate owner so ownerCount is >= 1 besides the target when needed.
            const founder = await user('founder');
            const ws = (await createWorkspace(sql, founder, { name: 'Matrix' })).workspaceId;
            const c = await user('caller');
            const t = await user('target');
            await join(founder, ws, c, 'member');
            await join(founder, ws, t, 'member');
            if (caller !== 'member')
              await changeMemberRole(sql, founder, ws, c.userId, { role: caller });
            if (target !== 'member')
              await changeMemberRole(sql, founder, ws, t.userId, { role: target });
            const [cnt] = await sql<{ n: number }[]>`
              select count(*)::int as n from public.workspace_members where workspace_id = ${ws} and role = 'owner'
            `;
            const expected = roleChangeRefusal({ caller, target, next, ownerCount: cnt!.n });
            const outcome = await changeMemberRole(sql, c, ws, t.userId, { role: next }).then(
              () => null,
              (e: unknown) =>
                e instanceof AppError ? (e.details as { reason: string }).reason : e,
            );
            expect(outcome, `${caller} sets ${target} -> ${next}`).toBe(expected);
          }
        }
      }
    }, 120_000);

    it('removal and leave', async () => {
      for (const caller of roles) {
        for (const target of roles) {
          const founder = await user('founder');
          const ws = (await createWorkspace(sql, founder, { name: 'Matrix' })).workspaceId;
          const c = await user('caller');
          const t = await user('target');
          await join(founder, ws, c, 'member');
          await join(founder, ws, t, 'member');
          if (caller !== 'member')
            await changeMemberRole(sql, founder, ws, c.userId, { role: caller });
          if (target !== 'member')
            await changeMemberRole(sql, founder, ws, t.userId, { role: target });
          const [cnt] = await sql<{ n: number }[]>`
            select count(*)::int as n from public.workspace_members where workspace_id = ${ws} and role = 'owner'
          `;
          const expected = removalRefusal({ caller, target, isSelf: false, ownerCount: cnt!.n });
          const outcome = await removeMember(sql, c, ws, t.userId).then(
            () => null,
            (e: unknown) => (e instanceof AppError ? (e.details as { reason: string }).reason : e),
          );
          expect(outcome, `${caller} removes ${target}`).toBe(expected);
        }
      }
      expect(leaveRefusal('owner', 1)).toBe('last_owner');
      expect(leaveRefusal('owner', 2)).toBeNull();
      expect(leaveRefusal('member', 1)).toBeNull();
    }, 120_000);
  });
});
