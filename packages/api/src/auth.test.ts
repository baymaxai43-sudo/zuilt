/**
 * Bearer-token authentication: header parsing, error mapping with an injected verifier,
 * and the real supabase-js wiring against a tiny local fake of the Supabase Auth API
 * (GET /auth/v1/user). A live Supabase project test is deferred (docs/deferred.md).
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { AuthApiError, AuthRetryableFetchError, type User } from '@supabase/supabase-js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadServerEnv } from '@zuilt/config';
import {
  bearerToken,
  cachingVerifier,
  createBearerAuthGateway,
  supabaseAuthConfig,
  supabaseTokenVerifier,
  type TokenVerifier,
} from './auth';

const USER_ID = '6f1c0c8e-1b8a-4c9e-9a51-6c1f2f0e9b11';
const ANON_KEY = 'test-anon-key-not-a-real-key-000000';
const user = {
  id: USER_ID,
  aud: 'authenticated',
  role: 'authenticated',
  email: 'ada@example.test',
  email_confirmed_at: '2026-12-25T00:00:00Z',
  app_metadata: {},
  user_metadata: {},
  created_at: '2026-12-25T00:00:00Z',
} as unknown as User;

const withAuth = (authorization?: string) =>
  new Request('http://api.test/api/me', {
    headers: authorization === undefined ? {} : { authorization },
  });

describe('bearerToken', () => {
  it('reads RFC 6750 bearer tokens', () => {
    expect(bearerToken(withAuth('Bearer abc.def-ghi_jkl'))).toBe('abc.def-ghi_jkl');
    expect(bearerToken(withAuth('bearer abc'))).toBe('abc');
  });

  it.each([undefined, '', 'Bearer', 'Bearer ', 'Basic abc', 'Bearer a b', 'Token abc'])(
    'rejects %s',
    (header) => {
      expect(bearerToken(withAuth(header))).toBeNull();
    },
  );

  it('rejects absurdly long headers', () => {
    expect(bearerToken(withAuth(`Bearer ${'a'.repeat(9000)}`))).toBeNull();
  });
});

describe('createBearerAuthGateway (injected verifier)', () => {
  function verifier(result: Awaited<ReturnType<TokenVerifier['getUser']>>) {
    const calls: string[] = [];
    const v: TokenVerifier = {
      getUser: async (token) => {
        calls.push(token);
        return result;
      },
    };
    return { v, calls };
  }

  it('verifies the token once per request and exposes it only after verification', async () => {
    const { v, calls } = verifier({ data: { user }, error: null });
    const gateway = createBearerAuthGateway(v, withAuth('Bearer good-token'));
    expect(await gateway.getUser()).toEqual({
      id: USER_ID,
      email: 'ada@example.test',
      emailConfirmed: true,
    });
    await gateway.getUser();
    expect(await gateway.getAccessToken()).toBe('good-token');
    expect(calls).toEqual(['good-token']);
  });

  it('never calls the Auth server without a token', async () => {
    const { v, calls } = verifier({ data: { user }, error: null });
    const gateway = createBearerAuthGateway(v, withAuth());
    expect(await gateway.getUser()).toBeNull();
    expect(await gateway.getAccessToken()).toBeNull();
    expect(calls).toEqual([]);
  });

  it('treats a rejected token (4xx) as signed out', async () => {
    const { v } = verifier({
      data: { user: null },
      error: new AuthApiError('invalid JWT', 401, 'bad_jwt'),
    });
    const gateway = createBearerAuthGateway(v, withAuth('Bearer expired'));
    expect(await gateway.getUser()).toBeNull();
    expect(await gateway.getAccessToken()).toBeNull();
  });

  it('maps Auth rate limits to RATE_LIMITED and outages to a hidden UPSTREAM_ERROR', async () => {
    const limited = verifier({
      data: { user: null },
      error: new AuthApiError('slow down', 429, 'over_request_rate_limit'),
    });
    await expect(
      createBearerAuthGateway(limited.v, withAuth('Bearer t')).getUser(),
    ).rejects.toMatchObject({ code: 'RATE_LIMITED' });

    const down = verifier({
      data: { user: null },
      error: new AuthRetryableFetchError('fetch failed', 0),
    });
    await expect(
      createBearerAuthGateway(down.v, withAuth('Bearer t')).getUser(),
    ).rejects.toMatchObject({ code: 'UPSTREAM_ERROR', expose: false });
  });

  it('requires the Supabase URL and anon key', () => {
    expect(() => supabaseAuthConfig(loadServerEnv({}))).toThrow(/not configured/);
  });
});

describe('supabaseTokenVerifier (real supabase-js against a local fake Auth API)', () => {
  let server: Server;
  let url: string;
  const seen: { apikey: string; authorization: string }[] = [];

  beforeAll(async () => {
    server = createServer((req, res) => {
      seen.push({
        apikey: String(req.headers.apikey ?? ''),
        authorization: String(req.headers.authorization ?? ''),
      });
      const path = new URL(req.url ?? '/', 'http://x').pathname;
      res.setHeader('content-type', 'application/json');
      res.setHeader('x-supabase-api-version', '2024-01-01');
      if (req.method === 'GET' && path === '/auth/v1/user') {
        if (req.headers.authorization === 'Bearer valid-access-token') {
          res.writeHead(200).end(JSON.stringify(user));
          return;
        }
        res
          .writeHead(401)
          .end(JSON.stringify({ code: 401, error_code: 'bad_jwt', msg: 'invalid JWT' }));
        return;
      }
      res.writeHead(404).end('{}');
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise((r) => server.close(() => r(undefined)));
  });

  it('accepts a token the Auth server verifies and rejects one it does not', async () => {
    const v = supabaseTokenVerifier({ url, anonKey: ANON_KEY });
    expect(supabaseTokenVerifier({ url, anonKey: ANON_KEY })).toBe(v); // one client per process

    const ok = createBearerAuthGateway(v, withAuth('Bearer valid-access-token'));
    expect((await ok.getUser())?.id).toBe(USER_ID);

    const bad = createBearerAuthGateway(v, withAuth('Bearer forged-token'));
    expect(await bad.getUser()).toBeNull();

    expect(seen.map((s) => s.authorization)).toEqual([
      'Bearer valid-access-token',
      'Bearer forged-token',
    ]);
    // Only the public anon key is ever sent as the API key.
    expect(new Set(seen.map((s) => s.apikey))).toEqual(new Set([ANON_KEY]));
  });
});

describe('cachingVerifier', () => {
  const user = { id: 'u1', email: 'a@b.test', email_confirmed_at: 'x' } as never;
  const token = (expSeconds: number) =>
    `h.${Buffer.from(JSON.stringify({ exp: expSeconds })).toString('base64url')}.s`;

  it('asks the Auth server once per token per minute and never caches refusals', async () => {
    let calls = 0;
    let t = 1_000_000;
    const v = cachingVerifier(
      async (tok) => {
        calls++;
        return tok.includes('bad')
          ? ({ data: { user: null }, error: { name: 'AuthApiError', status: 401 } } as never)
          : { data: { user }, error: null };
      },
      () => t,
    );
    const good = token(t / 1000 + 3600);
    await v.getUser(good);
    await v.getUser(good);
    expect(calls).toBe(1);
    t += 61_000;
    await v.getUser(good);
    expect(calls).toBe(2);
    await v.getUser('bad.token');
    await v.getUser('bad.token');
    expect(calls).toBe(4);
  });

  it('never trusts a token past its own expiry', async () => {
    let calls = 0;
    let t = 1_000_000;
    const v = cachingVerifier(
      async () => {
        calls++;
        return { data: { user }, error: null };
      },
      () => t,
    );
    const soon = token(t / 1000 + 5);
    await v.getUser(soon);
    t += 6_000;
    await v.getUser(soon);
    expect(calls).toBe(2);
  });
});
