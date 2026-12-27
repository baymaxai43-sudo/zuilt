import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadServerEnv, resetServerEnvCache } from '@zuilt/config';
import { createLogger } from '@zuilt/logger';
import { createApiRoute } from '@/lib/api/handler';
import { buildHealthReport, type HealthDeps } from '@/lib/server/health';

const silent = () => createLogger({ level: 'silent' });

function healthRoute(deps: HealthDeps) {
  return createApiRoute(silent, ({ logger }) => buildHealthReport(deps, logger));
}

const req = (headers: Record<string, string> = {}) =>
  new Request('http://localhost/api/health', { headers });

describe('GET /api/health (handler with injected deps)', () => {
  it('returns 200 ok when the database is up', async () => {
    const res = await healthRoute({
      env: () => loadServerEnv({ DATABASE_URL: 'postgres://u:p@localhost:5432/db' }),
      probe: () => ({ ping: async () => {}, latestMigration: async () => '20261225000000' }),
    })(req());
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.data).toMatchObject({
      status: 'ok',
      service: 'zuilt-web',
      checks: { app: { status: 'up' }, database: { status: 'up', migration: '20261225000000' } },
    });
    expect(body.requestId).toBe(res.headers.get('x-request-id'));
  });

  it('degrades gracefully (200, degraded) when DATABASE_URL is missing', async () => {
    const res = await healthRoute({ env: () => loadServerEnv({}), probe: () => null })(req());
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.status).toBe('degraded');
    expect(body.data.checks.database).toEqual({ status: 'not_configured' });
    expect(body.data.configuration).toEqual({
      database: false,
      supabase: false,
      supabaseServiceRole: false,
      ai: false,
      portfolioFetch: false,
      opportunitySearch: false,
    });
  });

  it('returns 503 unhealthy when the database is unreachable, without leaking details', async () => {
    const res = await healthRoute({
      env: () => loadServerEnv({ DATABASE_URL: 'postgres://u:topsecretpw@db.internal:5432/db' }),
      probe: () => ({
        ping: () => Promise.reject(new Error('connect ECONNREFUSED db.internal topsecretpw')),
        latestMigration: async () => null,
      }),
    })(req());
    expect(res.status).toBe(503);
    const text = await res.text();
    expect(text).not.toContain('topsecretpw');
    expect(text).not.toContain('db.internal');
    expect(JSON.parse(text).data).toMatchObject({
      status: 'unhealthy',
      checks: { database: { status: 'down', reason: 'error' } },
    });
  });

  it('omits configuration details in production', async () => {
    const res = await healthRoute({
      env: () =>
        loadServerEnv({
          APP_ENV: 'production',
          APP_URL: 'https://zuilt.example',
          DATABASE_URL: 'postgres://u:p@h:5432/d',
          NEXT_PUBLIC_SUPABASE_URL: 'https://project.example.test',
          NEXT_PUBLIC_SUPABASE_ANON_KEY: 'anon-key-placeholder-for-tests',
        }),
      probe: () => ({ ping: async () => {}, latestMigration: async () => null }),
    })(req());
    const body = await res.json();
    expect(body.data.environment).toBe('production');
    expect(body.data.configuration).toBeUndefined();
  });

  it('returns a CONFIG_ERROR envelope (500) for invalid env without exposing values', async () => {
    const res = await healthRoute({
      env: () => loadServerEnv({ DATABASE_URL: 'mysql://user:leakme@host/db' }),
      probe: () => null,
    })(req());
    expect(res.status).toBe(500);
    const body = await res.json();
    expect(body).toEqual({
      ok: false,
      error: {
        code: 'CONFIG_ERROR',
        message: 'The service is not configured correctly.',
        requestId: res.headers.get('x-request-id'),
      },
    });
    expect(JSON.stringify(body)).not.toContain('leakme');
  });

  it('honours a well-formed x-request-id and replaces a malformed one', async () => {
    const route = healthRoute({ env: () => loadServerEnv({}), probe: () => null });
    const kept = await route(req({ 'x-request-id': 'trace-abc_123' }));
    expect(kept.headers.get('x-request-id')).toBe('trace-abc_123');
    const replaced = await route(req({ 'x-request-id': 'bad id with spaces <script>' }));
    expect(replaced.headers.get('x-request-id')).toMatch(/^req_[0-9a-f-]{36}$/);
  });
});

describe('route modules (real wiring, process env)', () => {
  const saved = { ...process.env };

  beforeEach(() => {
    resetServerEnvCache();
    for (const key of Object.keys(process.env)) {
      if (
        /^(APP_|DATABASE_|SUPABASE_|NEXT_PUBLIC_|GEMINI_|AI_|LOG_LEVEL|HEALTH_|WORKER_)/.test(key)
      )
        delete process.env[key];
    }
    process.env.LOG_LEVEL = 'silent';
  });

  afterEach(() => {
    process.env = { ...saved };
    resetServerEnvCache();
    vi.resetModules();
  });

  it('/api/health degrades when the database env is missing', async () => {
    const { GET } = await import('./route');
    const res = await GET(req());
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.status).toBe('degraded');
  });

  it('/api/health/live always answers up', async () => {
    const { GET } = await import('./live/route');
    const res = await GET(new Request('http://localhost/api/health/live'));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, data: { status: 'up' } });
  });

  it('unknown /api paths return the NOT_FOUND envelope', async () => {
    const { GET } = await import('../[...path]/route');
    const res = await GET(new Request('http://localhost/api/nope'));
    expect(res.status).toBe(404);
    expect((await res.json()).error.code).toBe('NOT_FOUND');
  });
});
