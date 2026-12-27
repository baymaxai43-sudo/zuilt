import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { loadWebEnv } from '@zuilt/config';
import { ConfigError } from '@zuilt/errors';
import { createLogger } from '@zuilt/logger';
import { assertSameOrigin, createApiRoute, readJson } from '@/lib/api/handler';
import { isProtectedPath, loginPath, safeNextPath } from '@/lib/auth/redirects';
import { CookieJar } from '@/lib/http/cookies';
import { createAuthLinkHandlers } from '@/lib/server/auth-links';
import { createAuthRoutes } from '@/lib/server/auth-routes';
import type { WebServices } from '@/lib/server/services';
import { ACTIVE_WORKSPACE_COOKIE } from '@/lib/server/session';
import { FakeAuth } from '@/test/fake-auth';
import { TestBrowser } from '@/test/browser';

const silent = () => createLogger({ level: 'silent' });

describe('safeNextPath (open-redirect protection)', () => {
  it('keeps same-site paths', () => {
    expect(safeNextPath('/invite/abc?x=1')).toBe('/invite/abc?x=1');
    expect(safeNextPath('/app')).toBe('/app');
  });

  it.each([
    'https://evil.example',
    '//evil.example/x',
    '/\\evil.example',
    'javascript:alert(1)',
    '/api/auth/logout',
    '/auth/callback?next=//evil',
    '/a\u0000b',
    '',
    undefined,
    42,
  ])('rejects %j', (value) => {
    expect(safeNextPath(value)).toBe('/app');
  });

  it('builds login links and recognises protected paths', () => {
    expect(loginPath('/app/invite')).toBe('/login?next=%2Fapp%2Finvite');
    expect(loginPath('https://evil.example')).toBe('/login');
    expect(isProtectedPath('/app')).toBe(true);
    expect(isProtectedPath('/onboarding/cv')).toBe(true);
    expect(isProtectedPath('/application')).toBe(false);
    expect(isProtectedPath('/invite/abc')).toBe(false);
  });
});

describe('CookieJar', () => {
  it('reads request cookies and serialises writes, including deletions', () => {
    const jar = new CookieJar('a=1; b=two%20words');
    expect(jar.get('b')).toBe('two words');
    jar.setAll([{ name: 'a', value: '', options: { maxAge: 0 } }], {
      'cache-control': 'private, no-store',
    });
    jar.set('c', '3', { httpOnly: true, sameSite: 'lax', secure: true });
    expect(jar.getAll()).toEqual([
      { name: 'b', value: 'two words' },
      { name: 'c', value: '3' },
    ]);
    const headers = new Headers();
    jar.applyTo(headers);
    const set = headers.getSetCookie();
    expect(set).toHaveLength(2);
    expect(set[0]).toMatch(/^a=; Max-Age=0; Path=\//);
    expect(set[1]).toMatch(/^c=3; Path=\/; HttpOnly; Secure; SameSite=Lax$/);
    expect(headers.get('cache-control')).toBe('private, no-store');
  });
});

describe('request guards', () => {
  const post = (headers: Record<string, string>) =>
    new Request('http://localhost:3000/api/x', { method: 'POST', headers });

  it('assertSameOrigin allows same-origin and configured origins only', () => {
    expect(() => assertSameOrigin(post({ origin: 'http://localhost:3000' }))).not.toThrow();
    expect(() =>
      assertSameOrigin(post({ origin: 'https://app.zuilt.test' }), ['https://app.zuilt.test']),
    ).not.toThrow();
    expect(() => assertSameOrigin(post({ origin: 'https://evil.example' }))).toThrow(/Cross-site/);
    expect(() => assertSameOrigin(post({ 'sec-fetch-site': 'cross-site' }))).toThrow(/Cross-site/);
    expect(() => assertSameOrigin(post({ 'sec-fetch-site': 'same-origin' }))).not.toThrow();
    expect(() => assertSameOrigin(post({}))).not.toThrow(); // non-browser clients
    expect(() =>
      assertSameOrigin(
        new Request('http://localhost:3000/api/x', { headers: { origin: 'https://evil.example' } }),
      ),
    ).not.toThrow(); // GET is safe
  });

  it('readJson enforces content type, size and schema', async () => {
    const schema = z.object({ a: z.number() }).strict();
    const req = (body: string, type = 'application/json') =>
      new Request('http://x/', { method: 'POST', headers: { 'content-type': type }, body });
    await expect(readJson(req('{"a":1}'), schema)).resolves.toEqual({ a: 1 });
    await expect(
      readJson(req('a=1', 'application/x-www-form-urlencoded'), schema),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await expect(readJson(req('{oops'), schema)).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await expect(
      readJson(req(JSON.stringify({ a: 'x'.repeat(20_000) })), z.any()),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await expect(readJson(req('{"a":"1"}'), schema)).rejects.toMatchObject({ name: 'ZodError' });
  });

  it('createApiRoute passes params and writes cookies on error responses too', async () => {
    const route = createApiRoute<unknown, { id: string }>(silent, async (ctx) => {
      ctx.cookies.set('seen', ctx.params.id);
      throw new Error('boom with secret detail');
    });
    const res = await route(new Request('http://localhost/api/x'), {
      params: Promise.resolve({ id: 'p1' }),
    });
    expect(res.status).toBe(500);
    expect(res.headers.getSetCookie()[0]).toMatch(/^seen=p1/);
    expect(await res.text()).not.toContain('secret detail');
  });
});

describe("the web app's own routes (no database)", () => {
  const env = loadWebEnv({ LOG_LEVEL: 'silent' });
  const services = (auth: WebServices['auth']): WebServices => ({
    logger: silent,
    env: () => env,
    auth,
  });

  it('signs up, logs in and out with session cookies, refusing open redirects', async () => {
    const auth = new FakeAuth();
    const routes = createAuthRoutes(services(auth.gateway));
    const reg = await new TestBrowser().call(routes.register, {
      body: { email: 'cycle@example.test', password: 'correct horse battery', next: '/invite/x' },
    });
    expect(reg.status).toBe(201);
    expect(reg.body.data).toEqual({ status: 'signed_in', next: '/invite/x' });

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
    expect(b.cookies.has('fake_auth_session')).toBe(true);
    b.cookies.set(ACTIVE_WORKSPACE_COOKIE, crypto.randomUUID());
    expect((await b.call(routes.logout, { body: {} })).status).toBe(200);
    expect(b.cookies.has('fake_auth_session')).toBe(false);
    expect(b.cookies.has(ACTIVE_WORKSPACE_COOKIE)).toBe(false);
  });

  it('asks for email confirmation when the project requires it', async () => {
    const auth = new FakeAuth();
    auth.requireEmailConfirmation = true;
    const routes = createAuthRoutes(services(auth.gateway));
    const b = new TestBrowser();
    const reg = await b.call(routes.register, {
      body: { email: 'guest@example.test', password: 'correct horse battery' },
    });
    expect(reg.body.data.status).toBe('confirmation_required');
    const early = await b.call(routes.login, {
      body: { email: 'guest@example.test', password: 'correct horse battery' },
    });
    expect(early.status).toBe(403);
    auth.confirm('guest@example.test');
    const late = await b.call(routes.login, {
      body: { email: 'guest@example.test', password: 'correct horse battery' },
    });
    expect(late.status).toBe(200);
  });

  it('returns a generic CONFIG_ERROR when Supabase is not configured', async () => {
    const routes = createAuthRoutes(
      services(() => {
        throw new ConfigError('Supabase Auth is not configured: set NEXT_PUBLIC_SUPABASE_URL');
      }),
    );
    const res = await new TestBrowser().call(routes.login, {
      body: { email: 'a@b.co', password: 'x' },
    });
    expect(res.status).toBe(500);
    expect(res.body.error).toMatchObject({
      code: 'CONFIG_ERROR',
      message: 'The service is not configured correctly.',
    });
  });

  it('rejects weak registration input with field errors', async () => {
    const routes = createAuthRoutes(services(new FakeAuth().gateway));
    const res = await new TestBrowser().call(routes.register, {
      body: { email: 'not-an-email', password: 'short' },
    });
    expect(res.status).toBe(400);
    const paths = (res.body.error?.details as { path: string }[]).map((d) => d.path).sort();
    expect(paths).toEqual(['email', 'password']);
    expect(JSON.stringify(res.body)).not.toContain('short');
  });

  it('stores and clears the active-workspace preference the API reported', async () => {
    const routes = createAuthRoutes(services(new FakeAuth().gateway));
    const b = new TestBrowser();
    const id = crypto.randomUUID();
    const set = await b.call(routes.setActiveWorkspace, { body: { workspaceId: id } });
    expect(set.status).toBe(200);
    expect(b.cookies.get(ACTIVE_WORKSPACE_COOKIE)).toBe(id);
    expect(set.response.headers.getSetCookie()[0]).toMatch(/HttpOnly/i);
    expect(
      (await b.call(routes.setActiveWorkspace, { body: { workspaceId: 'not-a-uuid' } })).status,
    ).toBe(400);
    const cross = await b.call(routes.setActiveWorkspace, {
      body: { workspaceId: id },
      headers: { origin: 'https://evil.example' },
    });
    expect(cross.status).toBe(403);
    await b.call(routes.setActiveWorkspace, { body: { workspaceId: null } });
    expect(b.cookies.has(ACTIVE_WORKSPACE_COOKIE)).toBe(false);
  });
});

describe('auth email links', () => {
  const services = (ok: boolean): WebServices => ({
    logger: silent,
    env: () => loadWebEnv({}),
    auth: (cookies) => ({
      ...new FakeAuth().gateway(cookies),
      exchangeCodeForSession: async () => {
        if (!ok) throw new Error('bad code');
        cookies.setAll([{ name: 'sb-x-auth-token', value: 'session', options: { path: '/' } }]);
      },
      verifyEmailOtp: async () => {
        if (!ok) throw new Error('expired');
      },
    }),
  });

  it('exchanges the code, sets cookies and redirects to a safe next path', async () => {
    const res = await createAuthLinkHandlers(services(true)).callback(
      new Request('http://localhost:3000/auth/callback?code=abc&next=%2Finvite%2Ftok'),
    );
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe('http://localhost:3000/invite/tok');
    expect(res.headers.getSetCookie()[0]).toMatch(/^sb-x-auth-token=session/);
  });

  it('refuses open redirects and sends failures to /login with a generic error', async () => {
    const handlers = createAuthLinkHandlers(services(false));
    const res = await handlers.callback(
      new Request('http://localhost:3000/auth/callback?code=abc&next=https%3A%2F%2Fevil.example'),
    );
    expect(res.headers.get('location')).toBe('http://localhost:3000/login?error=link_invalid');
    const missing = await handlers.confirm(
      new Request('http://localhost:3000/auth/confirm?type=signup'),
    );
    expect(missing.headers.get('location')).toBe('http://localhost:3000/login?error=link_invalid');
    const ok = await createAuthLinkHandlers(services(true)).confirm(
      new Request(
        'http://localhost:3000/auth/confirm?token_hash=h&type=signup&next=https%3A%2F%2Fevil.example',
      ),
    );
    expect(ok.headers.get('location')).toBe('http://localhost:3000/app');
  });
});
