import { describe, expect, it } from 'vitest';
import { loadServerEnv } from '@zuilt/config';
import { createLogger } from '@zuilt/logger';
import { createApiRoute, type RouteHandler } from './handler';
import { API_ROUTES, createRouter } from './router';
import type { Routes } from './routes/routes';
import type { ApiServices } from './services';

const services: ApiServices = {
  logger: () => createLogger({ level: 'silent' }),
  env: () => loadServerEnv({}),
  sql: () => {
    throw new Error('unused');
  },
  identity: () => {
    throw new Error('unused');
  },
  auth: () => {
    throw new Error('unused');
  },
  allowedOrigins: () => [],
};

/** Every route answers with its own name and params, so the table can be checked. */
const echoRoutes = new Proxy({} as Routes, {
  get: (_t, name) =>
    createApiRoute(services.logger, async (ctx) => ({ data: { name, params: ctx.params } })),
});

const router: RouteHandler = createRouter({
  services,
  routes: echoRoutes,
  health: {
    env: () => loadServerEnv({}),
    probe: () => null,
  },
});

const call = async (method: string, path: string) => {
  const res = await router(new Request(`http://api.test${path}`, { method }));
  return { res, body: await res.json() };
};

describe('API router', () => {
  it('serves every API path with its params', async () => {
    const { body } = await call('GET', '/api/workspaces/w1/cvs/c1/versions/v1/download');
    expect(body.data).toEqual({
      name: 'downloadCvVersion',
      params: { workspaceId: 'w1', cvId: 'c1', versionId: 'v1' },
    });
  });

  it('prefers a literal segment over a param (POST /api/workspaces/active)', async () => {
    expect((await call('POST', '/api/workspaces/active')).body.data.name).toBe('switchWorkspace');
    expect((await call('GET', '/api/workspaces/active')).body.data.name).toBe('getWorkspace');
  });

  it('answers unknown paths with 404 and wrong methods with 405 + Allow', async () => {
    const missing = await call('GET', '/api/nope');
    expect(missing.res.status).toBe(404);
    expect(missing.body.error.code).toBe('NOT_FOUND');

    const wrong = await call('PUT', '/api/me');
    expect(wrong.res.status).toBe(405);
    expect(wrong.res.headers.get('allow')).toBe('GET');
    expect(wrong.body.error.code).toBe('METHOD_NOT_ALLOWED');
  });

  it('decodes path segments and refuses malformed encoding with 404', async () => {
    expect((await call('GET', '/api/workspaces/a%20b')).body.data.params).toEqual({
      workspaceId: 'a b',
    });
    expect((await call('GET', '/api/workspaces/%E0%A4%A')).res.status).toBe(404);
  });

  it('serves health at /health, /api/health and /api/health/live', async () => {
    for (const path of ['/health', '/api/health']) {
      const { res, body } = await call('GET', path);
      expect(res.status).toBe(200);
      expect(body.data.service).toBe('zuilt-api');
    }
    expect((await call('GET', '/api/health/live')).body.data).toEqual({ status: 'up' });
  });

  it('keeps the contract: the 67 data routes served before the move plus 12 M9, 6 M10 and 9 assistant routes', () => {
    // Sign-up, sign-in and sign-out (3 routes) stay in the web app.
    expect(API_ROUTES).toHaveLength(94);
  });

  it('has no duplicate method + path pairs', () => {
    const keys = API_ROUTES.map(([m, p]) => `${m} ${p}`);
    expect(new Set(keys).size).toBe(keys.length);
  });
});
