/**
 * Exercises the real @supabase/ssr + supabase-js wiring of the gateway against a
 * tiny local fake of the Supabase Auth (GoTrue) HTTP API. Proves that sign-in
 * writes session cookies through our CookieJar, that a later request reads the
 * session back from those cookies and verifies it with the Auth server, and that
 * sign-out clears it. (A live Supabase project test is deferred: docs/deferred.md.)
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { AuthApiError, AuthRetryableFetchError } from '@supabase/supabase-js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CookieJar } from '@/lib/http/cookies';
import { createSupabaseAuthGateway, fromAuthError, supabaseAuthConfig } from './supabase-gateway';
import { loadServerEnv } from '@zuilt/config';

const USER_ID = '6f1c0c8e-1b8a-4c9e-9a51-6c1f2f0e9b11';
const ANON_KEY = 'test-anon-key-not-a-real-key-000000';

function b64url(value: unknown) {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

function fakeJwt(sub: string) {
  const now = Math.floor(Date.now() / 1000);
  return [
    b64url({ alg: 'HS256', typ: 'JWT' }),
    b64url({ sub, role: 'authenticated', aud: 'authenticated', exp: now + 3600, iat: now }),
    'fake-signature',
  ].join('.');
}

const user = {
  id: USER_ID,
  aud: 'authenticated',
  role: 'authenticated',
  email: 'ada@example.test',
  email_confirmed_at: '2026-12-25T00:00:00Z',
  app_metadata: {},
  user_metadata: {},
  created_at: '2026-12-25T00:00:00Z',
};

async function body(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
}

function send(res: ServerResponse, status: number, payload?: unknown) {
  res.writeHead(status, {
    'content-type': 'application/json',
    'x-supabase-api-version': '2024-01-01',
  });
  res.end(payload === undefined ? '' : JSON.stringify(payload));
}

describe('Supabase auth gateway (against a local fake Auth API)', () => {
  let server: Server;
  let url: string;
  const validTokens = new Set<string>();
  const seenApiKeys = new Set<string>();

  beforeAll(async () => {
    server = createServer(async (req, res) => {
      seenApiKeys.add(String(req.headers.apikey ?? ''));
      const path = new URL(req.url ?? '/', 'http://x');
      if (req.method === 'POST' && path.pathname === '/auth/v1/token') {
        const { email, password } = await body(req);
        if (email !== 'ada@example.test' || password !== 'correct horse') {
          // Shape of real GoTrue errors.
          return send(res, 400, {
            code: 400,
            error_code: 'invalid_credentials',
            msg: 'Invalid login credentials',
          });
        }
        const access = fakeJwt(USER_ID);
        validTokens.add(access);
        return send(res, 200, {
          access_token: access,
          token_type: 'bearer',
          expires_in: 3600,
          expires_at: Math.floor(Date.now() / 1000) + 3600,
          refresh_token: 'refresh-1',
          user,
        });
      }
      if (req.method === 'GET' && path.pathname === '/auth/v1/user') {
        const token = String(req.headers.authorization ?? '').replace(/^Bearer /, '');
        if (!validTokens.has(token))
          return send(res, 403, { code: 403, error_code: 'bad_jwt', msg: 'invalid JWT' });
        return send(res, 200, user);
      }
      if (req.method === 'POST' && path.pathname === '/auth/v1/logout') {
        const token = String(req.headers.authorization ?? '').replace(/^Bearer /, '');
        validTokens.delete(token);
        res.writeHead(204).end();
        return;
      }
      if (req.method === 'POST' && path.pathname === '/auth/v1/signup') {
        await body(req);
        // Email confirmation on: user without a session.
        return send(res, 200, { ...user, email_confirmed_at: null, identities: [] });
      }
      send(res, 404, { msg: 'not found' });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve));
  });

  it('signs in, persists the session in cookies, reads it back, and signs out', async () => {
    const config = { url, anonKey: ANON_KEY };

    const loginJar = new CookieJar(null);
    const signedIn = await createSupabaseAuthGateway(config, loginJar).signInWithPassword({
      email: 'ada@example.test',
      password: 'correct horse',
    });
    expect(signedIn).toEqual({ id: USER_ID, email: 'ada@example.test', emailConfirmed: true });
    const written = loginJar.written;
    expect(written.length).toBeGreaterThan(0);
    expect(written.every((c) => c.name.startsWith('sb-'))).toBe(true);
    expect(written[0]?.options).toMatchObject({ path: '/', sameSite: 'lax' });

    // Next request: browser sends the cookies back.
    const headers = new Headers();
    loginJar.applyTo(headers);
    expect(headers.get('cache-control')).toMatch(/no-store/);
    const cookieHeader = written.map((c) => `${c.name}=${c.value}`).join('; ');
    const nextJar = new CookieJar(cookieHeader);
    const gateway = createSupabaseAuthGateway(config, nextJar);
    await expect(gateway.getUser()).resolves.toEqual(signedIn);

    await gateway.signOut();
    const cleared = nextJar.written.filter((c) => c.name.startsWith('sb-'));
    expect(cleared.length).toBeGreaterThan(0);
    expect(cleared.every((c) => c.value === '' || c.options.maxAge === 0)).toBe(true);

    // Only the anon key ever reaches the Auth API.
    expect([...seenApiKeys]).toEqual([ANON_KEY]);
  });

  it('treats missing or rejected sessions as signed out', async () => {
    const config = { url, anonKey: ANON_KEY };
    await expect(
      createSupabaseAuthGateway(config, new CookieJar(null)).getUser(),
    ).resolves.toBeNull();
    // A session cookie with a token the server does not accept.
    const jar = new CookieJar(null);
    await createSupabaseAuthGateway(config, jar).signInWithPassword({
      email: 'ada@example.test',
      password: 'correct horse',
    });
    validTokens.clear();
    const replay = new CookieJar(jar.written.map((c) => `${c.name}=${c.value}`).join('; '));
    await expect(createSupabaseAuthGateway(config, replay).getUser()).resolves.toBeNull();
  });

  it('maps wrong credentials and sign-up without a session', async () => {
    const gateway = createSupabaseAuthGateway({ url, anonKey: ANON_KEY }, new CookieJar(null));
    await expect(
      gateway.signInWithPassword({ email: 'ada@example.test', password: 'nope' }),
    ).rejects.toMatchObject({
      code: 'UNAUTHENTICATED',
      details: { reason: 'invalid_credentials' },
    });
    await expect(
      gateway.signUp({
        email: 'new@example.test',
        password: 'long enough',
        emailRedirectTo: `${url}/cb`,
      }),
    ).resolves.toMatchObject({ hasSession: false });
  });
});

describe('fromAuthError / supabaseAuthConfig', () => {
  it('maps Supabase error codes to client-safe errors', () => {
    const err = (code: string, status = 400) => new AuthApiError('upstream text', status, code);
    expect(fromAuthError(err('email_not_confirmed'))).toMatchObject({ code: 'FORBIDDEN' });
    expect(fromAuthError(err('user_already_exists', 422))).toMatchObject({ code: 'CONFLICT' });
    expect(fromAuthError(err('weak_password', 422))).toMatchObject({ code: 'VALIDATION_ERROR' });
    expect(fromAuthError(err('otp_expired', 403))).toMatchObject({ code: 'BAD_REQUEST' });
    expect(fromAuthError(err('over_request_rate_limit', 429))).toMatchObject({
      code: 'RATE_LIMITED',
    });
    const upstream = fromAuthError(
      new AuthRetryableFetchError('connect ECONNREFUSED secret-host', 0),
    );
    expect(upstream.code).toBe('UPSTREAM_ERROR');
    expect(upstream.publicMessage).not.toContain('secret-host');
  });

  it('reports missing configuration as a non-exposed CONFIG_ERROR', () => {
    expect(() => supabaseAuthConfig(loadServerEnv({}))).toThrow(
      expect.objectContaining({ code: 'CONFIG_ERROR', expose: false }),
    );
    expect(
      supabaseAuthConfig(
        loadServerEnv({
          NEXT_PUBLIC_SUPABASE_URL: 'https://project.example.test',
          NEXT_PUBLIC_SUPABASE_ANON_KEY: ANON_KEY,
        }),
      ),
    ).toEqual({ url: 'https://project.example.test', anonKey: ANON_KEY });
  });
});
