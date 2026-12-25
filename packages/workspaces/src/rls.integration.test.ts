/**
 * Row Level Security and workspace-isolation tests against a real Postgres.
 *
 * Runs only when TEST_DATABASE_URL points at a THROWAWAY server (CI service
 * container / local Postgres). Each run creates and drops its own database.
 * Queries run as the Supabase `authenticated` / `anon` roles with JWT claims set
 * exactly as Supabase does (see packages/db/src/context.ts).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withAnonContext, withUserContext, type Sql } from '@zuilt/db';
import { createTestDatabase, insertAuthUser, type TestDatabase } from '@zuilt/db/testing';
import {
  acceptInvitation,
  createInvitation,
  createWorkspace,
  getAccountState,
  listMyInvitations,
  listOpenInvitations,
  previewInvitation,
  requireMembership,
  revokeInvitation,
  skipCvOnboarding,
} from './service';
import { generateInvitationToken } from './tokens';

const baseUrl = process.env.TEST_DATABASE_URL;

type Actor = { userId: string; email: string };

describe.skipIf(!baseUrl)('RLS and workspace isolation (TEST_DATABASE_URL)', () => {
  let db: TestDatabase;
  let sql: Sql;
  let owner: Actor;
  let admin: Actor;
  let member: Actor;
  let outsider: Actor;
  let invitee: Actor;
  let unconfirmed: Actor;
  let wsA: string;
  let wsB: string;

  const actor = (u: { id: string; email: string }): Actor => ({ userId: u.id, email: u.email });
  const as = <T>(a: Actor, fn: Parameters<typeof withUserContext<T>>[2]) =>
    withUserContext(sql, a, fn);

  /** Directly seed an invitation with an arbitrary expiry (bypasses the API bounds). */
  async function seedInvitation(workspaceId: string, email: string, expiresAt: Date) {
    const { token, hash } = generateInvitationToken();
    await sql`
      insert into public.workspace_invitations (workspace_id, email, role, token_hash, invited_by, expires_at, created_at)
      values (${workspaceId}, ${email}, 'member', ${hash}, ${owner.userId}, ${expiresAt},
              ${new Date(expiresAt.getTime() - 3_600_000)})
    `;
    return token;
  }

  beforeAll(async () => {
    db = await createTestDatabase(baseUrl!, 'rls');
    sql = db.sql;
    owner = actor(await insertAuthUser(sql, { email: 'owner@a.test', displayName: 'Olu' }));
    admin = actor(await insertAuthUser(sql, { email: 'admin@a.test' }));
    member = actor(await insertAuthUser(sql, { email: 'member@a.test' }));
    outsider = actor(await insertAuthUser(sql, { email: 'outsider@b.test' }));
    invitee = actor(await insertAuthUser(sql, { email: 'invitee@new.test' }));
    unconfirmed = actor(
      await insertAuthUser(sql, { email: 'unconfirmed@new.test', confirmed: false }),
    );

    wsA = (await createWorkspace(sql, owner, { name: 'Workspace A' })).workspaceId;
    wsB = (await createWorkspace(sql, outsider, { name: 'Workspace B' })).workspaceId;

    // admin and member join A through invitations (the only path into a workspace).
    const adminInv = await createInvitation(sql, owner, wsA, {
      email: admin.email,
      role: 'admin',
    });
    await acceptInvitation(sql, admin, { token: adminInv.token });
    const memberInv = await createInvitation(sql, owner, wsA, {
      email: member.email,
      role: 'member',
    });
    await acceptInvitation(sql, member, { token: memberInv.token });
  }, 60_000);

  afterAll(async () => {
    await db?.drop();
  });

  describe('schema guarantees', () => {
    it('every public table has RLS enabled', async () => {
      const rows = await sql<{ table: string }[]>`
        select c.relname as table from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'public' and c.relkind in ('r', 'p') and not c.relrowsecurity
      `;
      expect(rows).toEqual([]);
    });

    it('auth.users triggers provision users and profiles', async () => {
      const [row] = await sql<{ email: string; display_name: string | null }[]>`
        select u.email::text as email, p.display_name from public.users u
        join public.user_profiles p on p.user_id = u.id where u.id = ${owner.userId}
      `;
      expect(row).toEqual({ email: 'owner@a.test', display_name: 'Olu' });
    });

    it('only the intended private functions are executable by API roles', async () => {
      const rows = await sql<{ fn: string; anon: boolean; authenticated: boolean }[]>`
        select p.oid::regprocedure::text as fn,
               has_function_privilege('anon', p.oid, 'execute') as anon,
               has_function_privilege('authenticated', p.oid, 'execute') as authenticated
        from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'private'
      `;
      const byName = new Map(rows.map((r) => [r.fn.split('(')[0], r]));
      for (const internal of [
        'private.write_audit_log',
        'private.require_user',
        'private.current_confirmed_email',
        'private.accept_invitation_locked',
        'private.handle_auth_user_created',
        'private.set_updated_at',
      ]) {
        expect(byName.get(internal), internal).toMatchObject({ anon: false, authenticated: false });
      }
      expect(rows.filter((r) => r.anon).map((r) => r.fn)).toEqual([
        'private.get_invitation_preview(bytea)',
      ]);
    });
  });

  describe('workspace isolation', () => {
    it('a non-member cannot read another workspace, its members, invitations or audit log', async () => {
      const seen = await as(outsider, async (tx) => ({
        workspaces: await tx`select id from public.workspaces where id = ${wsA}`,
        members: await tx`select user_id from public.workspace_members where workspace_id = ${wsA}`,
        invitations:
          await tx`select id from public.workspace_invitations where workspace_id = ${wsA}`,
        audit: await tx`select id from public.audit_logs where workspace_id = ${wsA}`,
        allWorkspaces: await tx<{ id: string }[]>`select id from public.workspaces`,
      }));
      expect(seen.workspaces).toHaveLength(0);
      expect(seen.members).toHaveLength(0);
      expect(seen.invitations).toHaveLength(0);
      expect(seen.audit).toHaveLength(0);
      expect(seen.allWorkspaces.map((r) => r.id)).toEqual([wsB]);
    });

    it('members see their workspace and co-members, but not strangers', async () => {
      const seen = await as(member, async (tx) => ({
        workspaces: await tx<{ id: string }[]>`select id from public.workspaces`,
        members: await tx`select user_id from public.workspace_members where workspace_id = ${wsA}`,
        users: await tx<{ id: string }[]>`select id from public.users`,
        profiles: await tx`select user_id from public.user_profiles`,
      }));
      expect(seen.workspaces.map((r) => r.id)).toEqual([wsA]);
      expect(seen.members).toHaveLength(3);
      expect(seen.users.map((r) => r.id).sort()).toEqual(
        [owner.userId, admin.userId, member.userId].sort(),
      );
      expect(seen.users.map((r) => r.id)).not.toContain(outsider.userId);
      expect(seen.profiles).toHaveLength(3);
    });

    it('nobody can write workspaces, memberships, invitations or audit logs directly', async () => {
      const attempts: Array<
        [string, (tx: Parameters<Parameters<typeof as>[1]>[0]) => Promise<unknown>]
      > = [
        [
          'insert workspace',
          (tx) => tx`insert into public.workspaces (name, slug) values ('x', 'x-1')`,
        ],
        [
          'join workspace',
          (tx) =>
            tx`insert into public.workspace_members (workspace_id, user_id, role) values (${wsA}, ${outsider.userId}, 'owner')`,
        ],
        [
          'promote self',
          (tx) => tx`update public.workspace_members set role = 'owner' where user_id = auth.uid()`,
        ],
        ['delete workspace', (tx) => tx`delete from public.workspaces where id = ${wsA}`],
        [
          'forge invitation',
          (tx) =>
            tx`insert into public.workspace_invitations (workspace_id, email, token_hash, expires_at) values (${wsA}, 'x@y.z', ${Buffer.alloc(32)}, now() + interval '1 day')`,
        ],
        [
          'write audit log',
          (tx) =>
            tx`insert into public.audit_logs (workspace_id, action) values (${wsA}, 'workspace.created')`,
        ],
        [
          'call internal audit helper',
          (tx) => tx`select private.write_audit_log(${wsA}, 'a.b', null, null)`,
        ],
      ];
      for (const who of [outsider, member, owner]) {
        for (const [label, attempt] of attempts) {
          await expect(as(who, attempt), `${label} as ${who.email}`).rejects.toMatchObject({
            code: '42501', // insufficient_privilege
          });
        }
      }
    });

    it('anon can read nothing', async () => {
      for (const table of [
        'users',
        'user_profiles',
        'workspaces',
        'workspace_members',
        'workspace_invitations',
        'audit_logs',
      ]) {
        await expect(
          withAnonContext(sql, (tx) => tx.unsafe(`select 1 from public.${table} limit 1`)),
          table,
        ).rejects.toMatchObject({ code: '42501' });
      }
      await expect(
        withAnonContext(sql, (tx) => tx`select * from private.create_workspace('x')`),
      ).rejects.toMatchObject({ code: '42501' });
    });

    it('users can update only their own profile, and only granted columns', async () => {
      const updated = await as(
        member,
        (tx) =>
          tx`update public.user_profiles set display_name = 'Hacked' where user_id = ${owner.userId} returning user_id`,
      );
      expect(updated).toHaveLength(0);
      const own = await as(
        member,
        (tx) =>
          tx`update public.user_profiles set display_name = 'Mia' where user_id = auth.uid() returning display_name`,
      );
      expect(own).toEqual([{ display_name: 'Mia' }]);
      await expect(
        as(
          member,
          (tx) =>
            tx`update public.user_profiles set user_id = ${owner.userId} where user_id = auth.uid()`,
        ),
      ).rejects.toMatchObject({ code: '42501' });
    });

    it('invitation token hashes are never selectable by API roles', async () => {
      await expect(
        as(owner, (tx) => tx`select token_hash from public.workspace_invitations`),
      ).rejects.toMatchObject({ code: '42501' });
    });

    it('requireMembership rejects non-members (NOT_FOUND) and insufficient roles (FORBIDDEN)', async () => {
      await expect(requireMembership(sql, outsider, wsA)).rejects.toMatchObject({
        code: 'NOT_FOUND',
      });
      await expect(requireMembership(sql, member, wsA, ['owner', 'admin'])).rejects.toMatchObject({
        code: 'FORBIDDEN',
      });
      await expect(requireMembership(sql, admin, wsA, ['owner', 'admin'])).resolves.toMatchObject({
        role: 'admin',
      });
      await expect(
        requireMembership(sql, owner, '00000000-0000-4000-8000-000000000000'),
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    });

    it('audit log is visible to owners/admins of the workspace only', async () => {
      const ownerView = await as(
        owner,
        (tx) =>
          tx<
            { action: string }[]
          >`select action from public.audit_logs where workspace_id = ${wsA} order by id`,
      );
      expect(ownerView.map((r) => r.action)).toEqual(
        expect.arrayContaining([
          'workspace.created',
          'workspace.invitation_created',
          'workspace.invitation_accepted',
          'workspace.member_added',
        ]),
      );
      const memberView = await as(member, (tx) => tx`select 1 from public.audit_logs`);
      expect(memberView).toHaveLength(0);
    });
  });

  describe('invitations', () => {
    it('members cannot invite; non-members get NOT_FOUND; admins can', async () => {
      await expect(
        createInvitation(sql, member, wsA, { email: 'x@new.test', role: 'member' }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      await expect(
        createInvitation(sql, outsider, wsA, { email: 'x@new.test', role: 'member' }),
      ).rejects.toMatchObject({ code: 'NOT_FOUND', details: { reason: 'workspace_not_found' } });
      await expect(
        createInvitation(sql, admin, wsA, { email: 'x@new.test', role: 'member' }),
      ).resolves.toMatchObject({ email: 'x@new.test' });
      await expect(listOpenInvitations(sql, member, wsA)).rejects.toMatchObject({
        code: 'FORBIDDEN',
      });
    });

    it('refuses inviting an existing member and owner role', async () => {
      await expect(
        createInvitation(sql, owner, wsA, { email: 'MEMBER@a.test', role: 'member' }),
      ).rejects.toMatchObject({ code: 'CONFLICT', details: { reason: 'already_member' } });
      await expect(
        as(
          owner,
          (tx) =>
            tx`select * from private.create_workspace_invitation(${wsA}, 'z@new.test', 'owner', ${Buffer.alloc(32, 1)}, now() + interval '1 day')`,
        ),
      ).rejects.toMatchObject({ code: 'ZA422' });
    });

    it('previews a link anonymously without exposing other data, and 404s unknown tokens', async () => {
      const inv = await createInvitation(sql, owner, wsA, { email: invitee.email, role: 'member' });
      await expect(previewInvitation(sql, inv.token)).resolves.toMatchObject({
        workspaceName: 'Workspace A',
        email: invitee.email,
        status: 'pending',
        invitedByName: 'Olu',
      });
      await expect(previewInvitation(sql, generateInvitationToken().token)).rejects.toMatchObject({
        code: 'NOT_FOUND',
      });
      await expect(previewInvitation(sql, 'not-a-token')).rejects.toMatchObject({
        code: 'NOT_FOUND',
      });
    });

    it('rejects acceptance by a different account, then accepts for the invited email; reuse is rejected', async () => {
      const inv = await createInvitation(sql, owner, wsA, { email: invitee.email, role: 'member' });
      // Wrong account (outsider) holding the link.
      await expect(acceptInvitation(sql, outsider, { token: inv.token })).rejects.toMatchObject({
        code: 'FORBIDDEN',
        details: { reason: 'invitation_email_mismatch' },
      });
      // Pending list shows it to the invited user only.
      expect((await listMyInvitations(sql, invitee)).map((i) => i.id)).toContain(inv.id);
      expect(await listMyInvitations(sql, outsider)).toEqual([]);

      const joined = await acceptInvitation(sql, invitee, { token: inv.token });
      expect(joined).toMatchObject({ workspaceId: wsA, role: 'member' });
      // Double submit by the same user is idempotent.
      await expect(acceptInvitation(sql, invitee, { token: inv.token })).resolves.toMatchObject({
        workspaceId: wsA,
      });
      // Reuse by anyone else is rejected (even though the outsider is otherwise valid).
      await expect(acceptInvitation(sql, outsider, { token: inv.token })).rejects.toMatchObject({
        code: 'FORBIDDEN',
      });
      await expect(previewInvitation(sql, inv.token)).resolves.toMatchObject({
        status: 'accepted',
      });
    });

    it('rejects reuse of an accepted token by another account with the same address', async () => {
      // Simulates a token forwarded to a second account that has the same (case-folded) email.
      const twinEmail = 'twin@new.test';
      const first = actor(await insertAuthUser(sql, { email: twinEmail }));
      const inv = await createInvitation(sql, owner, wsA, { email: twinEmail, role: 'member' });
      await acceptInvitation(sql, first, { token: inv.token });
      await sql`update auth.users set email = 'twin-old@new.test' where id = ${first.userId}`;
      const second = actor(await insertAuthUser(sql, { email: 'TWIN@new.test' }));
      await expect(acceptInvitation(sql, second, { token: inv.token })).rejects.toMatchObject({
        code: 'CONFLICT',
        details: { reason: 'invitation_used' },
      });
    });

    it('rejects expired tokens', async () => {
      const email = 'late@new.test';
      const late = actor(await insertAuthUser(sql, { email }));
      const token = await seedInvitation(wsA, email, new Date(Date.now() - 60_000));
      await expect(acceptInvitation(sql, late, { token })).rejects.toMatchObject({
        code: 'CONFLICT',
        details: { reason: 'invitation_expired' },
      });
      await expect(previewInvitation(sql, token)).resolves.toMatchObject({ status: 'expired' });
      expect(await listMyInvitations(sql, late)).toEqual([]);
      await expect(requireMembership(sql, late, wsA)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    });

    it('rejects revoked tokens, and re-inviting rotates the token', async () => {
      const email = 'rotate@new.test';
      const person = actor(await insertAuthUser(sql, { email }));
      const first = await createInvitation(sql, owner, wsA, { email, role: 'member' });
      const second = await createInvitation(sql, owner, wsA, { email, role: 'admin' });
      await expect(acceptInvitation(sql, person, { token: first.token })).rejects.toMatchObject({
        details: { reason: 'invitation_revoked' },
      });
      await revokeInvitation(sql, owner, wsA, second.id);
      await expect(acceptInvitation(sql, person, { token: second.token })).rejects.toMatchObject({
        details: { reason: 'invitation_revoked' },
      });
      // Revoking through another workspace's route is "not found".
      await expect(revokeInvitation(sql, outsider, wsB, second.id)).rejects.toMatchObject({
        code: 'NOT_FOUND',
      });
    });

    it('requires a confirmed email to accept', async () => {
      const inv = await createInvitation(sql, owner, wsA, {
        email: unconfirmed.email,
        role: 'member',
      });
      await expect(acceptInvitation(sql, unconfirmed, { token: inv.token })).rejects.toMatchObject({
        code: 'FORBIDDEN',
        details: { reason: 'email_not_confirmed' },
      });
      expect(await listMyInvitations(sql, unconfirmed)).toEqual([]);
    });

    it('accepting by id works only for the addressee', async () => {
      const email = 'byid@new.test';
      const person = actor(await insertAuthUser(sql, { email }));
      const inv = await createInvitation(sql, owner, wsA, { email, role: 'member' });
      await expect(acceptInvitation(sql, outsider, { invitationId: inv.id })).rejects.toMatchObject(
        {
          code: 'NOT_FOUND',
        },
      );
      await expect(acceptInvitation(sql, person, { invitationId: inv.id })).resolves.toMatchObject({
        workspaceId: wsA,
      });
    });
  });

  describe('onboarding gate', () => {
    it('a new user needs a workspace; after joining they need onboarding; skipping CV completes it', async () => {
      const fresh = actor(await insertAuthUser(sql, { email: 'fresh@new.test' }));
      let state = await getAccountState(sql, fresh);
      expect(state).toMatchObject({
        needsWorkspace: true,
        needsOnboarding: false,
        memberships: [],
      });
      await expect(skipCvOnboarding(sql, fresh)).rejects.toMatchObject({ code: 'CONFLICT' });

      await createWorkspace(sql, fresh, { name: 'Fresh Start' });
      state = await getAccountState(sql, fresh);
      expect(state).toMatchObject({ needsWorkspace: false, needsOnboarding: true });
      expect(state.memberships[0]).toMatchObject({ name: 'Fresh Start', role: 'owner' });

      state = await skipCvOnboarding(sql, fresh);
      expect(state.needsOnboarding).toBe(false);
      expect(state.onboarding.cvStatus).toBe('skipped');
    });

    it('create_workspace requires an authenticated user', async () => {
      await expect(
        sql.begin(async (tx) => {
          await tx.unsafe('set local role authenticated');
          return tx`select * from private.create_workspace('x')`;
        }),
      ).rejects.toMatchObject({ code: 'ZA401' });
    });
  });
});
