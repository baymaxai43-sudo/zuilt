import { describe, expect, it } from 'vitest';
import { createApiClient, fieldError, isWebRoute, type ApiClientDeps } from './api';

interface Seen {
  url: string;
  init: RequestInit;
}

function client(options: {
  token?: string | null;
  apiUrl?: string | null;
  respond?: (url: string) => Response;
}) {
  const seen: Seen[] = [];
  const deps: ApiClientDeps = {
    apiUrl: () => (options.apiUrl === undefined ? 'https://api.zuilt.test' : options.apiUrl),
    accessToken: async () => (options.token === undefined ? 'access-token' : options.token),
    fetch: async (input, init) => {
      const url = String(input);
      seen.push({ url, init: init ?? {} });
      return (
        options.respond?.(url) ??
        new Response(JSON.stringify({ ok: true, data: { url } }), {
          headers: { 'content-type': 'application/json' },
        })
      );
    },
  };
  return { api: createApiClient(deps), seen };
}

describe('browser API client', () => {
  it('sends data calls to the backend API with the bearer token and no cookies', async () => {
    const { api, seen } = client({});
    const res = await api('/api/workspaces/w1/campaigns', { body: { name: 'X' } });
    expect(res.ok).toBe(true);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toBe('https://api.zuilt.test/api/workspaces/w1/campaigns');
    expect(seen[0]!.init).toMatchObject({
      method: 'POST',
      credentials: 'omit',
      headers: { authorization: 'Bearer access-token', 'content-type': 'application/json' },
      body: '{"name":"X"}',
    });
  });

  it('keeps the web app’s own routes same-origin with cookies and no token', async () => {
    const { api, seen } = client({});
    await api('/api/auth/login', { body: { email: 'a@b.co', password: 'x' } });
    expect(seen[0]!.url).toBe('/api/auth/login');
    expect(seen[0]!.init.credentials).toBe('same-origin');
    expect(seen[0]!.init.headers).not.toHaveProperty('authorization');
    expect(isWebRoute('/api/session/active-workspace')).toBe(true);
    expect(isWebRoute('/api/workspaces')).toBe(false);
  });

  it('calls without a token when signed out (the API answers 401)', async () => {
    const { api, seen } = client({ token: null });
    await api('/api/me');
    expect(seen[0]!.init.headers).not.toHaveProperty('authorization');
  });

  it('stores an active-workspace change the API reports in the web app’s cookie', async () => {
    const id = '33333333-3333-4333-8333-333333333333';
    const { api, seen } = client({
      respond: (url) =>
        url.startsWith('https://api.zuilt.test')
          ? new Response(JSON.stringify({ ok: true, data: {} }), {
              headers: { 'x-zuilt-active-workspace': id },
            })
          : new Response(JSON.stringify({ ok: true, data: {} })),
    });
    await api('/api/workspaces/active', { body: { workspaceId: id } });
    expect(seen.map((s) => s.url)).toEqual([
      'https://api.zuilt.test/api/workspaces/active',
      '/api/session/active-workspace',
    ]);
    expect(seen[1]!.init).toMatchObject({
      method: 'POST',
      credentials: 'same-origin',
      body: JSON.stringify({ workspaceId: id }),
    });

    const cleared = client({
      respond: () =>
        new Response(JSON.stringify({ ok: true, data: {} }), {
          headers: { 'x-zuilt-active-workspace': '' },
        }),
    });
    await cleared.api('/api/workspaces/w1/leave', { body: {} });
    expect(cleared.seen[1]!.init.body).toBe(JSON.stringify({ workspaceId: null }));
  });

  it('turns network failures and a missing configuration into NETWORK_ERROR', async () => {
    const down = createApiClient({
      apiUrl: () => 'https://api.zuilt.test',
      accessToken: async () => null,
      fetch: async () => {
        throw new TypeError('Failed to fetch');
      },
    });
    expect(await down('/api/me')).toMatchObject({ ok: false, error: { code: 'NETWORK_ERROR' } });
    const { api, seen } = client({ apiUrl: null });
    expect(await api('/api/me')).toMatchObject({ ok: false, error: { code: 'NETWORK_ERROR' } });
    expect(seen).toHaveLength(0);
  });

  it('fieldError reads the first validation message for a field', () => {
    const failure = {
      ok: false as const,
      error: {
        code: 'VALIDATION_ERROR',
        message: 'x',
        details: [{ path: 'email', message: 'Enter a valid email' }],
      },
    };
    expect(fieldError(failure, 'email')).toBe('Enter a valid email');
    expect(fieldError(failure, 'name')).toBeUndefined();
  });
});
