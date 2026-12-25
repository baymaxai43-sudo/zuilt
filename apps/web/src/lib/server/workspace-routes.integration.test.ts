/**
 * M3 API route tests: real route handlers + real Postgres (RLS) + in-memory auth.
 * Runs only with TEST_DATABASE_URL (a THROWAWAY server; a fresh database is created
 * and dropped). Covers switching, settings and member management: 401 / 404 / 403
 * responses, CSRF refusal, cookie handling and the last-owner rule over HTTP.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadServerEnv } from '@zuilt/config';
import { createTestDatabase, type TestDatabase } from '@zuilt/db/testing';
import { createLogger } from '@zuilt/logger';
import { FakeAuth } from '@/test/fake-auth';
import { TestBrowser } from '@/test/browser';
import { identityAdaptersFromEnv } from './services';
import { createRoutes, type Routes } from './routes';
import { ACTIVE_WORKSPACE_COOKIE } from './session';

const baseUrl = process.env.TEST_DATABASE_URL;

describe.skipIf(!baseUrl)('workspace management routes (TEST_DATABASE_URL)', () => {
  let db: TestDatabase;
  let auth: FakeAuth;
  let routes: Routes;
  let seq = 0;

  async function signUp(label: string) {
    const browser = new TestBrowser();
    const email = `${label}-${++seq}@routes.test`;
    const res = await browser.call(routes.register, {
      body: { email, password: 'correct horse battery' },
    });
    expect(res.status).toBe(201);
    await auth.confirm(email);
    const me = await browser.call(routes.me);
    return { browser, email, userId: me.body.data.user.id as string };
  }

  async function createWs(owner: TestBrowser, name: string): Promise<string> {
    const res = await owner.call(routes.createWorkspace, { body: { name } });
    expect(res.status).toBe(201);
    return res.body.data.workspace.workspaceId;
  }

  async function invite(
    owner: TestBrowser,
    workspaceId: string,
    who: { browser: TestBrowser; email: string },
    role: 'admin' | 'member',
  ) {
    const res = await owner.call(routes.createInvitation, {
      params: { workspaceId },
      body: { email: who.email, role },
    });
    expect(res.status).toBe(201);
    const token = new URL(res.body.data.inviteUrl).pathname.split('/').pop()!;
    const accepted = await who.browser.call(routes.acceptInvitation, { body: { token } });
    expect(accepted.status).toBe(200);
  }

  async function team() {
    const owner = await signUp('owner');
    const admin = await signUp('admin');
    const member = await signUp('member');
    const outsider = await signUp('outsider');
    const ws = await createWs(owner.browser, 'Team');
    await invite(owner.browser, ws, admin, 'admin');
    await invite(owner.browser, ws, member, 'member');
    await createWs(outsider.browser, 'Elsewhere');
    return { ws, owner, admin, member, outsider };
  }

  beforeAll(async () => {
    db = await createTestDatabase(baseUrl!, 'wsroutes');
    auth = new FakeAuth(() => db.sql);
    const env = loadServerEnv({ APP_URL: 'http://localhost:3000', LOG_LEVEL: 'silent' });
    routes = createRoutes({
      logger: () => createLogger({ level: 'silent' }),
      env: () => env,
      sql: () => db.sql,
      auth: (cookies) => auth.gateway(cookies),
      identity: () => identityAdaptersFromEnv(env),
    });
  }, 60_000);

  afterAll(async () => {
    await db?.drop();
  });

  it('rejects unauthenticated access to every M3 route', async () => {
    const anon = new TestBrowser();
    const p = { workspaceId: crypto.randomUUID() };
    const m = { ...p, userId: crypto.randomUUID() };
    const calls = [
      anon.call(routes.switchWorkspace, { body: { workspaceId: p.workspaceId } }),
      anon.call(routes.updateWorkspace, { method: 'PATCH', params: p, body: { name: 'X' } }),
      anon.call(routes.deleteWorkspace, {
        method: 'DELETE',
        params: p,
        body: { confirmName: 'X' },
      }),
      anon.call(routes.listMembers, { params: p }),
      anon.call(routes.updateMember, { method: 'PATCH', params: m, body: { role: 'admin' } }),
      anon.call(routes.removeMember, { method: 'DELETE', params: m }),
      anon.call(routes.leaveWorkspace, { params: p, body: {} }),
      anon.call(routes.transferOwnership, { params: p, body: { userId: m.userId } }),
    ];
    for (const res of await Promise.all(calls)) {
      expect(res.status).toBe(401);
      expect(res.body.error?.code).toBe('UNAUTHENTICATED');
    }
  });

  it('switches between the caller’s workspaces without signing out; non-members get 404', async () => {
    const { ws, member, outsider } = await team();
    const own = await createWs(member.browser, 'Personal');
    expect(member.browser.cookies.get(ACTIVE_WORKSPACE_COOKIE)).toBe(own);

    const switched = await member.browser.call(routes.switchWorkspace, {
      body: { workspaceId: ws },
    });
    expect(switched.status).toBe(200);
    expect(switched.body.data).toMatchObject({
      activeWorkspaceId: ws,
      workspace: { workspaceId: ws, role: 'member' },
    });
    expect(member.browser.cookies.get(ACTIVE_WORKSPACE_COOKIE)).toBe(ws);
    const me = await member.browser.call(routes.me);
    expect(me.body.data.activeWorkspaceId).toBe(ws);
    expect(me.body.data.memberships).toHaveLength(2);

    // Outsider: 404, cookie unchanged.
    const before = outsider.browser.cookies.get(ACTIVE_WORKSPACE_COOKIE);
    const refused = await outsider.browser.call(routes.switchWorkspace, {
      body: { workspaceId: ws },
    });
    expect(refused.status).toBe(404);
    expect(outsider.browser.cookies.get(ACTIVE_WORKSPACE_COOKIE)).toBe(before);

    // Strict body.
    const bad = await member.browser.call(routes.switchWorkspace, {
      body: { workspaceId: ws, role: 'owner' },
    });
    expect(bad.status).toBe(400);
    expect(bad.body.error?.code).toBe('VALIDATION_ERROR');
  });

  it('settings: GET returns permissions; rename is owner/admin only; others 403/404', async () => {
    const { ws, owner, admin, member, outsider } = await team();
    const params = { workspaceId: ws };

    const asMember = await member.browser.call(routes.getWorkspace, { params });
    expect(asMember.body.data.permissions).toMatchObject({
      canEditSettings: false,
      canManageMembers: false,
    });
    const asOwner = await owner.browser.call(routes.getWorkspace, { params });
    expect(asOwner.body.data.permissions).toMatchObject({ canDeleteWorkspace: true });

    const renamed = await admin.browser.call(routes.updateWorkspace, {
      method: 'PATCH',
      params,
      body: { name: '  Renamed   Team ' },
    });
    expect(renamed.status).toBe(200);
    expect(renamed.body.data.workspace).toMatchObject({ name: 'Renamed Team', role: 'admin' });

    const forbidden = await member.browser.call(routes.updateWorkspace, {
      method: 'PATCH',
      params,
      body: { name: 'Nope' },
    });
    expect(forbidden.status).toBe(403);
    const hidden = await outsider.browser.call(routes.updateWorkspace, {
      method: 'PATCH',
      params,
      body: { name: 'Nope' },
    });
    expect(hidden.status).toBe(404);

    const crossSite = await owner.browser.call(routes.updateWorkspace, {
      method: 'PATCH',
      params,
      body: { name: 'CSRF' },
      headers: { origin: 'https://evil.example' },
    });
    expect(crossSite.status).toBe(403);
    expect(
      (await owner.browser.call(routes.getWorkspace, { params })).body.data.workspace.name,
    ).toBe('Renamed Team');

    const unknownField = await owner.browser.call(routes.updateWorkspace, {
      method: 'PATCH',
      params,
      body: { name: 'X', slug: 'hack' },
    });
    expect(unknownField.status).toBe(400);
  });

  it('member management over HTTP: list, role change, remove; matrix enforced', async () => {
    const { ws, owner, admin, member, outsider } = await team();
    const params = { workspaceId: ws };

    const list = await member.browser.call(routes.listMembers, { params });
    expect(list.status).toBe(200);
    expect(list.body.data.members.map((m: { role: string }) => m.role)).toEqual([
      'owner',
      'admin',
      'member',
    ]);
    expect((await outsider.browser.call(routes.listMembers, { params })).status).toBe(404);

    const promote = await admin.browser.call(routes.updateMember, {
      method: 'PATCH',
      params: { ...params, userId: member.userId },
      body: { role: 'admin' },
    });
    expect(promote.status).toBe(200);
    expect(promote.body.data.member).toMatchObject({ userId: member.userId, role: 'admin' });

    const adminToOwner = await admin.browser.call(routes.updateMember, {
      method: 'PATCH',
      params: { ...params, userId: member.userId },
      body: { role: 'owner' },
    });
    expect(adminToOwner.status).toBe(403);

    const lastOwner = await owner.browser.call(routes.updateMember, {
      method: 'PATCH',
      params: { ...params, userId: owner.userId },
      body: { role: 'member' },
    });
    expect(lastOwner.status).toBe(409);
    expect(lastOwner.body.error?.details?.reason).toBe('last_owner');

    const malformed = await owner.browser.call(routes.updateMember, {
      method: 'PATCH',
      params: { ...params, userId: 'not-a-uuid' },
      body: { role: 'member' },
    });
    expect(malformed.status).toBe(404);
    const stranger = await owner.browser.call(routes.updateMember, {
      method: 'PATCH',
      params: { ...params, userId: outsider.userId },
      body: { role: 'member' },
    });
    expect(stranger.status).toBe(404);
    expect(stranger.body.error?.details?.reason).toBe('member_not_found');

    const removeSelf = await owner.browser.call(routes.removeMember, {
      method: 'DELETE',
      params: { ...params, userId: owner.userId },
    });
    expect(removeSelf.status).toBe(409);

    const removed = await admin.browser.call(routes.removeMember, {
      method: 'DELETE',
      params: { ...params, userId: member.userId },
    });
    expect(removed.status).toBe(200);
    // The removed member immediately loses access and the workspace leaves their list.
    expect((await member.browser.call(routes.getWorkspace, { params })).status).toBe(404);
    const me = await member.browser.call(routes.me);
    expect(me.body.data.memberships).toEqual([]);
    expect(me.body.data.activeWorkspaceId).toBeNull();
  });

  it('leave moves the active workspace; the last owner cannot leave; transfer then leave works', async () => {
    const { ws, owner, admin, member } = await team();
    const params = { workspaceId: ws };
    const personal = await createWs(member.browser, 'Mine');
    await member.browser.call(routes.switchWorkspace, { body: { workspaceId: ws } });

    const left = await member.browser.call(routes.leaveWorkspace, { params, body: {} });
    expect(left.status).toBe(200);
    expect(left.body.data).toEqual({ left: true, activeWorkspaceId: personal });
    expect(member.browser.cookies.get(ACTIVE_WORKSPACE_COOKIE)).toBe(personal);

    const blocked = await owner.browser.call(routes.leaveWorkspace, { params, body: {} });
    expect(blocked.status).toBe(409);
    expect(blocked.body.error?.details?.reason).toBe('last_owner');

    const notOwner = await admin.browser.call(routes.transferOwnership, {
      params,
      body: { userId: admin.userId },
    });
    expect(notOwner.status).toBe(403);

    const transfer = await owner.browser.call(routes.transferOwnership, {
      params,
      body: { userId: admin.userId },
    });
    expect(transfer.status).toBe(200);
    expect(
      transfer.body.data.members.map((m: { userId: string; role: string }) => [m.userId, m.role]),
    ).toEqual([
      [admin.userId, 'owner'],
      [owner.userId, 'admin'],
    ]);

    const nowLeaves = await owner.browser.call(routes.leaveWorkspace, { params, body: {} });
    expect(nowLeaves.status).toBe(200);
    expect(nowLeaves.body.data.activeWorkspaceId).toBeNull();
    expect(owner.browser.cookies.has(ACTIVE_WORKSPACE_COOKIE)).toBe(false);
    expect((await owner.browser.call(routes.me)).body.data.needsWorkspace).toBe(true);
  });

  it('delete requires owner and the exact name; afterwards nobody can reach it', async () => {
    const { ws, owner, admin } = await team();
    const params = { workspaceId: ws };
    expect(
      (
        await admin.browser.call(routes.deleteWorkspace, {
          method: 'DELETE',
          params,
          body: { confirmName: 'Team' },
        })
      ).status,
    ).toBe(403);
    const mismatch = await owner.browser.call(routes.deleteWorkspace, {
      method: 'DELETE',
      params,
      body: { confirmName: 'team' },
    });
    expect(mismatch.status).toBe(400);
    expect(mismatch.body.error?.details?.reason).toBe('workspace_name_mismatch');

    const deleted = await owner.browser.call(routes.deleteWorkspace, {
      method: 'DELETE',
      params,
      body: { confirmName: 'Team' },
    });
    expect(deleted.status).toBe(200);
    expect(deleted.body.data).toEqual({ deleted: true, activeWorkspaceId: null });
    for (const who of [owner, admin]) {
      expect((await who.browser.call(routes.getWorkspace, { params })).status).toBe(404);
    }
  });
});
