import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { loadServerEnv } from '@zuilt/config';
import { ConfigError } from '@zuilt/errors';
import { createLogger } from '@zuilt/logger';
import type { Membership } from '@zuilt/workspaces';
import { assertAllowedOrigin, createApiRoute, readJson } from './handler';
import { createRoutes } from './routes/routes';
import type { ApiServices } from './services';
import { resolveActiveWorkspace, WorkspaceHint } from './session';
import { FakeAuth } from './test/fake-auth';
import { ORIGIN, TestBrowser } from './test/browser';

const silent = () => createLogger({ level: 'silent' });

describe('request guards', () => {
  const post = (headers: Record<string, string>) =>
    new Request('http://localhost:4000/api/x', { method: 'POST', headers });

  it('assertAllowedOrigin allows the API origin and the CORS allow-list only', () => {
    expect(() => assertAllowedOrigin(post({ origin: 'http://localhost:4000' }))).not.toThrow();
    expect(() =>
      assertAllowedOrigin(post({ origin: 'https://app.zuilt.test' }), ['https://app.zuilt.test']),
    ).not.toThrow();
    expect(() => assertAllowedOrigin(post({ origin: 'https://evil.example' }))).toThrow(
      /Cross-site/,
    );
    // A legitimate CORS request from the web app carries Sec-Fetch-Site: cross-site.
    expect(() =>
      assertAllowedOrigin(
        post({ origin: 'https://app.zuilt.test', 'sec-fetch-site': 'cross-site' }),
        ['https://app.zuilt.test'],
      ),
    ).not.toThrow();
    expect(() => assertAllowedOrigin(post({ 'sec-fetch-site': 'cross-site' }))).toThrow(
      /Cross-site/,
    );
    expect(() => assertAllowedOrigin(post({}))).not.toThrow(); // server-to-server calls
    expect(() =>
      assertAllowedOrigin(
        new Request('http://localhost:4000/api/x', { headers: { origin: 'https://evil.example' } }),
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

  it('createApiRoute passes params, hides internal errors and reports workspace changes', async () => {
    const failing = createApiRoute<unknown, { id: string }>(silent, async () => {
      throw new Error('boom with secret detail');
    });
    const res = await failing(new Request('http://localhost/api/x'), {
      params: Promise.resolve({ id: 'p1' }),
    });
    expect(res.status).toBe(500);
    expect(await res.text()).not.toContain('secret detail');

    const switching = createApiRoute<unknown, { id: string }>(silent, async (ctx) => {
      ctx.workspace.set(ctx.params.id);
      return { data: { preferred: ctx.workspace.preferred() } };
    });
    const id = '11111111-1111-4111-8111-111111111111';
    const ok = await switching(new Request('http://localhost/api/x'), {
      params: Promise.resolve({ id }),
    });
    expect(ok.headers.get('x-zuilt-active-workspace')).toBe(id);
    expect(ok.headers.get('set-cookie')).toBeNull();
    expect((await ok.json()).data.preferred).toBe(id);
  });
});

describe('WorkspaceHint', () => {
  const id = '22222222-2222-4222-8222-222222222222';
  const req = (value?: string) =>
    new Request('http://x/', {
      headers: value === undefined ? {} : { 'x-zuilt-workspace': value },
    });

  it('reads a well-formed preference header and ignores anything else', () => {
    expect(WorkspaceHint.fromRequest(req(id)).preferred()).toBe(id);
    expect(WorkspaceHint.fromRequest(req('not-a-uuid')).preferred()).toBeUndefined();
    expect(WorkspaceHint.fromRequest(req()).preferred()).toBeUndefined();
  });

  it('only answers with a header when the active workspace changed', () => {
    const untouched = new Headers();
    WorkspaceHint.fromRequest(req(id)).applyTo(untouched);
    expect(untouched.has('x-zuilt-active-workspace')).toBe(false);

    const hint = WorkspaceHint.fromRequest(req(id));
    hint.clear();
    const cleared = new Headers();
    hint.applyTo(cleared);
    expect(cleared.get('x-zuilt-active-workspace')).toBe('');
    expect(hint.preferred()).toBeUndefined();
  });
});

describe('resolveActiveWorkspace', () => {
  const m = (id: string): Membership => ({
    workspaceId: id,
    name: id,
    slug: id,
    role: 'member',
    joinedAt: '',
  });
  it('honours the preference only for a current membership', () => {
    expect(resolveActiveWorkspace([m('a'), m('b')], 'b')?.workspaceId).toBe('b');
    expect(resolveActiveWorkspace([m('a'), m('b')], 'zzz')?.workspaceId).toBe('a');
    expect(resolveActiveWorkspace([], 'a')).toBeNull();
  });
});

describe('routes without a database', () => {
  const env = loadServerEnv({ LOG_LEVEL: 'silent' });
  const noDb = (): never => {
    throw new Error('database must not be touched');
  };
  const services = (auth: ApiServices['auth']): ApiServices => ({
    logger: silent,
    env: () => env,
    sql: noDb,
    identity: noDb,
    auth,
    allowedOrigins: () => [ORIGIN],
  });

  it('returns 401 for requests without a valid bearer token before any database access', async () => {
    const routes = createRoutes(services(new FakeAuth(noDb).gateway));
    const anon = await new TestBrowser().call(routes.me);
    expect(anon.status).toBe(401);
    const forged = new TestBrowser();
    forged.token = 'forged-token';
    expect((await forged.call(routes.me)).status).toBe(401);
  });

  it('returns a generic CONFIG_ERROR when Supabase is not configured', async () => {
    const routes = createRoutes(
      services(() => {
        throw new ConfigError('Supabase Auth is not configured: set NEXT_PUBLIC_SUPABASE_URL');
      }),
    );
    const res = await new TestBrowser().call(routes.me);
    expect(res.status).toBe(500);
    expect(res.body.error).toMatchObject({
      code: 'CONFIG_ERROR',
      message: 'The service is not configured correctly.',
    });
  });

  it('refuses writes from origins outside the allow-list before authenticating', async () => {
    const routes = createRoutes(services(noDb));
    const res = await new TestBrowser().call(routes.createWorkspace, {
      body: { name: 'Evil' },
      headers: { origin: 'https://evil.example' },
    });
    expect(res.status).toBe(403);
  });
});
