/**
 * API route tests: real route handlers + real Postgres (RLS) + in-memory auth.
 * Runs only with TEST_DATABASE_URL (a THROWAWAY server; a fresh database is created
 * and dropped). Proves that identity and workspace membership are validated
 * server-side on every route.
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

describe.skipIf(!baseUrl)('API routes with database (TEST_DATABASE_URL)', () => {
  let db: TestDatabase;
  let auth: FakeAuth;
  let routes: Routes;

  async function signUp(email: string, password = 'correct horse battery') {
    const browser = new TestBrowser();
    const res = await browser.call(routes.register, { body: { email, password } });
    expect(res.status).toBe(201);
    return browser;
  }

  beforeAll(async () => {
    db = await createTestDatabase(baseUrl!, 'routes');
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

  it('rejects unauthenticated access to every protected route', async () => {
    const anon = new TestBrowser();
    const ws = { workspaceId: crypto.randomUUID() };
    const calls = [
      anon.call(routes.me),
      anon.call(routes.myInvitations),
      anon.call(routes.listWorkspaces),
      anon.call(routes.createWorkspace, { body: { name: 'X' } }),
      anon.call(routes.getWorkspace, { params: ws }),
      anon.call(routes.listInvitations, { params: ws }),
      anon.call(routes.createInvitation, { params: ws, body: { email: 'a@b.co' } }),
      anon.call(routes.acceptInvitation, { body: { token: 'x'.repeat(43) } }),
      anon.call(routes.onboardingCv, { body: { action: 'skip' } }),
    ];
    for (const res of await Promise.all(calls)) {
      expect(res.status).toBe(401);
      expect(res.body.error?.code).toBe('UNAUTHENTICATED');
    }
  });

  it('registration -> workspace gate -> create workspace -> onboarding -> app', async () => {
    const ada = await signUp('ada@example.test');

    let me = await ada.call(routes.me);
    expect(me.status).toBe(200);
    expect(me.body.data).toMatchObject({
      needsWorkspace: true,
      needsOnboarding: false,
      memberships: [],
      activeWorkspaceId: null,
    });

    // CV step is refused before a workspace exists.
    expect((await ada.call(routes.onboardingCv, { body: { action: 'skip' } })).status).toBe(409);

    const created = await ada.call(routes.createWorkspace, { body: { name: '  Ada   Labs ' } });
    expect(created.status).toBe(201);
    expect(created.body.data.workspace).toMatchObject({ name: 'Ada Labs', role: 'owner' });
    const workspaceId = created.body.data.workspace.workspaceId as string;
    expect(ada.cookies.get(ACTIVE_WORKSPACE_COOKIE)).toBe(workspaceId);
    expect(created.response.headers.get('set-cookie')).toMatch(/HttpOnly/i);

    me = await ada.call(routes.me);
    expect(me.body.data).toMatchObject({
      needsWorkspace: false,
      needsOnboarding: true,
      activeWorkspaceId: workspaceId,
    });

    const cv = await ada.call(routes.onboardingCv, { body: { action: 'skip' } });
    expect(cv.status).toBe(200);
    expect(cv.body.data).toMatchObject({
      needsOnboarding: false,
      onboarding: { cvStatus: 'skipped' },
    });

    const got = await ada.call(routes.getWorkspace, { params: { workspaceId } });
    expect(got.body.data.workspace).toMatchObject({ workspaceId, role: 'owner' });
  });

  it('validates membership server-side on workspace routes', async () => {
    const owner = await signUp('owner@example.test');
    const outsider = await signUp('outsider@example.test');
    const { workspaceId } = (await owner.call(routes.createWorkspace, { body: { name: 'Owned' } }))
      .body.data.workspace;

    const params = { workspaceId };
    expect((await outsider.call(routes.getWorkspace, { params })).status).toBe(404);
    expect((await outsider.call(routes.listInvitations, { params })).status).toBe(404);
    const forged = await outsider.call(routes.createInvitation, {
      params,
      body: { email: 'outsider@example.test', role: 'admin' },
    });
    expect(forged.status).toBe(404);
    // A forged active-workspace cookie does not grant anything.
    outsider.cookies.set(ACTIVE_WORKSPACE_COOKIE, workspaceId);
    const list = await outsider.call(routes.listWorkspaces);
    expect(list.body.data).toEqual({ workspaces: [], activeWorkspaceId: null });
    // Malformed ids are indistinguishable from unknown ones.
    expect(
      (await owner.call(routes.getWorkspace, { params: { workspaceId: 'nope' } })).status,
    ).toBe(404);
  });

  it('invites a new registrant who previews, registers and joins; reuse and other accounts are rejected', async () => {
    const owner = await signUp('lead@example.test');
    const member = await signUp('member2@example.test');
    const { workspaceId } = (await owner.call(routes.createWorkspace, { body: { name: 'Team' } }))
      .body.data.workspace;

    // Owner invites; the plaintext token only appears in the one-time inviteUrl.
    const invited = await owner.call(routes.createInvitation, {
      params: { workspaceId },
      body: { email: 'New.Person@Example.test' },
    });
    expect(invited.status).toBe(201);
    const inviteUrl = new URL(invited.body.data.inviteUrl);
    expect(inviteUrl.origin).toBe('http://localhost:3000');
    const token = inviteUrl.pathname.split('/').pop()!;
    expect(invited.body.data.invitation).toEqual(
      expect.objectContaining({ email: 'new.person@example.test', role: 'member' }),
    );
    expect(JSON.stringify(invited.body.data.invitation)).not.toContain(token);

    const listed = await owner.call(routes.listInvitations, { params: { workspaceId } });
    expect(listed.body.data.invitations).toHaveLength(1);
    expect(JSON.stringify(listed.body)).not.toContain(token);

    // A plain member cannot invite (member2 joins first via its own invitation).
    const m2 = await owner.call(routes.createInvitation, {
      params: { workspaceId },
      body: { email: 'member2@example.test' },
    });
    const m2Token = new URL(m2.body.data.inviteUrl).pathname.split('/').pop()!;
    expect((await member.call(routes.acceptInvitation, { body: { token: m2Token } })).status).toBe(
      200,
    );
    const denied = await member.call(routes.createInvitation, {
      params: { workspaceId },
      body: { email: 'someone@example.test' },
    });
    expect(denied.status).toBe(403);

    // Anonymous preview of the link.
    const visitor = new TestBrowser();
    const preview = await visitor.call(routes.previewInvitation, { body: { token } });
    expect(preview.status).toBe(200);
    expect(preview.body.data.invitation).toMatchObject({
      workspaceName: 'Team',
      email: 'new.person@example.test',
      status: 'pending',
    });

    // A different signed-in account cannot use the link.
    const wrong = await member.call(routes.acceptInvitation, { body: { token } });
    expect(wrong.status).toBe(403);

    // The invitee registers (any case of the address) and accepts.
    const register = await visitor.call(routes.register, {
      body: {
        email: 'new.person@example.test',
        password: 'correct horse battery',
        next: `/invite/${token}`,
      },
    });
    expect(register.body.data).toEqual({ status: 'signed_in', next: `/invite/${token}` });
    const accepted = await visitor.call(routes.acceptInvitation, { body: { token } });
    expect(accepted.status).toBe(200);
    expect(accepted.body.data.workspace).toMatchObject({ workspaceId, role: 'member' });
    expect(visitor.cookies.get(ACTIVE_WORKSPACE_COOKIE)).toBe(workspaceId);

    // Reuse: the token is spent.
    const outsider = await signUp('late@example.test');
    const reuse = await outsider.call(routes.acceptInvitation, { body: { token } });
    expect([403, 409]).toContain(reuse.status);
    const again = await visitor.call(routes.previewInvitation, { body: { token } });
    expect(again.body.data.invitation.status).toBe('accepted');

    // Garbage tokens are a uniform 404.
    const bogus = await visitor.call(routes.acceptInvitation, { body: { token: 'garbage' } });
    expect(bogus.status).toBe(404);
  });

  it('shows pending invitations to the addressee only after email confirmation', async () => {
    auth.requireEmailConfirmation = true;
    try {
      expect(
        (
          await new TestBrowser().call(routes.register, {
            body: { email: 'host@example.test', password: 'correct horse battery' },
          })
        ).body.data.status,
      ).toBe('confirmation_required');
      await auth.confirm('host@example.test');
      const host = new TestBrowser();
      expect(
        (
          await host.call(routes.login, {
            body: { email: 'host@example.test', password: 'correct horse battery' },
          })
        ).status,
      ).toBe(200);
      const { workspaceId } = (
        await host.call(routes.createWorkspace, { body: { name: 'Hosted' } })
      ).body.data.workspace;
      await host.call(routes.createInvitation, {
        params: { workspaceId },
        body: { email: 'guest@example.test' },
      });

      const guest = new TestBrowser();
      const reg = await guest.call(routes.register, {
        body: { email: 'guest@example.test', password: 'correct horse battery' },
      });
      expect(reg.body.data.status).toBe('confirmation_required');
      // Unconfirmed: cannot sign in yet.
      const early = await guest.call(routes.login, {
        body: { email: 'guest@example.test', password: 'correct horse battery' },
      });
      expect(early.status).toBe(403);

      await auth.confirm('guest@example.test');
      await guest.call(routes.login, {
        body: { email: 'guest@example.test', password: 'correct horse battery' },
      });
      const mine = await guest.call(routes.myInvitations);
      expect(mine.body.data.invitations).toHaveLength(1);
      const [inv] = mine.body.data.invitations;
      expect(inv).toMatchObject({ workspaceId, workspaceName: 'Hosted' });
      const joined = await guest.call(routes.acceptInvitation, { body: { invitationId: inv.id } });
      expect(joined.status).toBe(200);
      expect((await guest.call(routes.myInvitations)).body.data.invitations).toEqual([]);
    } finally {
      auth.requireEmailConfirmation = false;
    }
  });

  it('revokes invitations (owner/admin only) and rejects revoked tokens', async () => {
    const owner = await signUp('rev-owner@example.test');
    const other = await signUp('rev-other@example.test');
    const { workspaceId } = (await owner.call(routes.createWorkspace, { body: { name: 'Rev' } }))
      .body.data.workspace;
    const created = await owner.call(routes.createInvitation, {
      params: { workspaceId },
      body: { email: 'rev-other@example.test' },
    });
    const invitationId = created.body.data.invitation.id as string;
    const token = new URL(created.body.data.inviteUrl).pathname.split('/').pop()!;

    const notYours = await other.call(routes.revokeInvitation, {
      method: 'DELETE',
      params: { workspaceId, invitationId },
    });
    expect(notYours.status).toBe(404);

    const revoked = await owner.call(routes.revokeInvitation, {
      method: 'DELETE',
      params: { workspaceId, invitationId },
    });
    expect(revoked.status).toBe(200);
    const accept = await other.call(routes.acceptInvitation, { body: { token } });
    expect(accept.status).toBe(409);
    expect(accept.body.error?.details).toEqual({ reason: 'invitation_revoked' });
  });

  it('refuses cross-site and non-JSON writes before touching data', async () => {
    const user = await signUp('csrf@example.test');
    const crossSite = await user.call(routes.createWorkspace, {
      body: { name: 'Evil' },
      headers: { origin: 'https://evil.example' },
    });
    expect(crossSite.status).toBe(403);
    const fetchSite = await user.call(routes.createWorkspace, {
      body: { name: 'Evil' },
      headers: { origin: '', 'sec-fetch-site': 'cross-site' },
    });
    expect(fetchSite.status).toBe(403);
    const form = await user.call(routes.createWorkspace, {
      body: { name: 'Form' },
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
    });
    expect(form.status).toBe(400);
    const extra = await user.call(routes.createWorkspace, { body: { name: 'Ok', role: 'owner' } });
    expect(extra.status).toBe(400);
    expect(extra.body.error?.code).toBe('VALIDATION_ERROR');
    const list = await user.call(routes.listWorkspaces);
    expect(list.body.data.workspaces).toEqual([]);
  });

  it('logs in and out', async () => {
    await signUp('cycle@example.test', 'correct horse battery');
    const b = new TestBrowser();
    const bad = await b.call(routes.login, {
      body: { email: 'cycle@example.test', password: 'wrong-password' },
    });
    expect(bad.status).toBe(401);
    const ok = await b.call(routes.login, {
      body: {
        email: 'cycle@example.test',
        password: 'correct horse battery',
        next: 'https://evil.example/x',
      },
    });
    expect(ok.status).toBe(200);
    expect(ok.body.data.next).toBe('/app'); // open redirect refused
    expect((await b.call(routes.me)).status).toBe(200);
    expect((await b.call(routes.logout, { body: {} })).status).toBe(200);
    expect((await b.call(routes.me)).status).toBe(401);
  });
});
