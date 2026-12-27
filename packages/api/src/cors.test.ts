import { describe, expect, it } from 'vitest';
import { withCors } from './cors';
import type { RouteHandler } from './handler';

const WEB = 'https://app.zuilt.test';
const inner: RouteHandler = async () =>
  new Response('{"ok":true}', {
    status: 200,
    headers: { 'content-type': 'application/json', 'x-request-id': 'req_1' },
  });
const handler = withCors(inner, () => [WEB]);

const preflight = (origin: string, method = 'POST') =>
  new Request('https://api.zuilt.test/api/workspaces', {
    method: 'OPTIONS',
    headers: {
      origin,
      'access-control-request-method': method,
      'access-control-request-headers': 'authorization, content-type',
    },
  });

describe('CORS', () => {
  it('answers a preflight from an allowed origin with 204 and the allowed methods/headers', async () => {
    const res = await handler(preflight(WEB));
    expect(res.status).toBe(204);
    expect(res.headers.get('access-control-allow-origin')).toBe(WEB);
    expect(res.headers.get('access-control-allow-methods')).toContain('PATCH');
    expect(res.headers.get('access-control-allow-headers')).toBe(
      'authorization, content-type, x-request-id, x-zuilt-workspace',
    );
    expect(res.headers.get('access-control-max-age')).toBe('600');
    // Bearer tokens only: credentials are never allowed.
    expect(res.headers.has('access-control-allow-credentials')).toBe(false);
    expect(res.headers.get('vary')).toContain('Origin');
  });

  it('refuses a preflight from any other origin without CORS headers', async () => {
    for (const origin of ['https://evil.example', `${WEB}.evil.example`, 'null', `${WEB}/`]) {
      const res = await handler(preflight(origin));
      expect(res.status).toBe(403);
      expect(res.headers.has('access-control-allow-origin')).toBe(false);
      expect((await res.json()).error.code).toBe('FORBIDDEN');
    }
  });

  it('adds CORS headers to actual responses for allowed origins only', async () => {
    const ok = await handler(
      new Request('https://api.zuilt.test/api/me', { headers: { origin: WEB } }),
    );
    expect(ok.headers.get('access-control-allow-origin')).toBe(WEB);
    expect(ok.headers.get('access-control-expose-headers')).toBe(
      'x-request-id, x-zuilt-active-workspace',
    );
    expect(ok.headers.get('vary')).toBe('Origin');

    const evil = await handler(
      new Request('https://api.zuilt.test/api/me', { headers: { origin: 'https://evil.example' } }),
    );
    expect(evil.headers.has('access-control-allow-origin')).toBe(false);
    expect(evil.headers.get('vary')).toBe('Origin');
  });

  it('passes requests without Origin (server-to-server, health checks) through untouched', async () => {
    const res = await handler(new Request('https://api.zuilt.test/health'));
    expect(res.status).toBe(200);
    expect(res.headers.has('access-control-allow-origin')).toBe(false);
  });

  it('treats an OPTIONS request that is not a preflight as a normal request', async () => {
    const res = await handler(
      new Request('https://api.zuilt.test/api/me', { method: 'OPTIONS', headers: { origin: WEB } }),
    );
    expect(res.status).toBe(200);
  });

  it('allows nobody when the allow-list cannot be read', async () => {
    const broken = withCors(inner, () => {
      throw new Error('invalid CORS_ALLOWED_ORIGINS');
    });
    expect((await broken(preflight(WEB))).status).toBe(403);
  });
});
