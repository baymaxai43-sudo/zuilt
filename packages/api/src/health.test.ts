import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadServerEnv, resetServerEnvCache } from '@zuilt/config';
import { createLogger } from '@zuilt/logger';
import { createApiRoute } from './handler';
import { buildHealthReport, type HealthDeps } from './health';

const silent = () => createLogger({ level: 'silent' });

function healthRoute(deps: HealthDeps) {
  return createApiRoute(silent, ({ logger }) => buildHealthReport(deps, logger));
}

const req = (headers: Record<string, string> = {}) =>
  new Request('http://localhost/api/health', { headers });

describe('GET /health and /api/health (handler with injected deps)', () => {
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
      service: 'zuilt-api',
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
      corsOrigins: false,
      gmail: false,
    });
    expect(body.data.integrations).toEqual({ gmail: { configured: false } });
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
          CORS_ALLOWED_ORIGINS: 'https://zuilt.example',
        }),
      probe: () => ({ ping: async () => {}, latestMigration: async () => null }),
    })(req());
    const body = await res.json();
    expect(body.data.environment).toBe('production');
    expect(body.data.configuration).toBeUndefined();
    expect(body.data.integrations).toEqual({ gmail: { configured: false } });
  });

  it('reports gmail configured in production without leaking any of its values', async () => {
    const secret = 'gocspx-not-a-real-secret-value';
    const encryptionKey = Buffer.alloc(32, 5).toString('base64');
    const res = await healthRoute({
      env: () =>
        loadServerEnv({
          APP_ENV: 'production',
          APP_URL: 'https://zuilt.example',
          DATABASE_URL: 'postgres://u:p@h:5432/d',
          NEXT_PUBLIC_SUPABASE_URL: 'https://project.example.test',
          NEXT_PUBLIC_SUPABASE_ANON_KEY: 'anon-key-placeholder-for-tests',
          CORS_ALLOWED_ORIGINS: 'https://zuilt.example',
          GOOGLE_CLIENT_ID: '1234567890-abc.apps.googleusercontent.com',
          GOOGLE_CLIENT_SECRET: secret,
          GOOGLE_OAUTH_REDIRECT_URI: 'https://api.zuilt.example/api/integrations/gmail/callback',
          ENCRYPTION_KEY: encryptionKey,
        }),
      probe: () => ({ ping: async () => {}, latestMigration: async () => null }),
    })(req());
    const text = await res.text();
    expect(JSON.parse(text).data.integrations).toEqual({ gmail: { configured: true } });
    for (const value of [secret, encryptionKey, '1234567890-abc', 'api.zuilt.example']) {
      expect(text).not.toContain(value);
    }
  });

  it('reports gmail not configured when a variable is malformed (never a crash)', async () => {
    const res = await healthRoute({
      env: () =>
        loadServerEnv({
          GOOGLE_CLIENT_ID: '1234567890-abc.apps.googleusercontent.com',
          GOOGLE_CLIENT_SECRET: 'gocspx-not-a-real-secret-value',
          GOOGLE_OAUTH_REDIRECT_URI: 'https://api.zuilt.example/wrong/path',
          ENCRYPTION_KEY: 'too-short',
        }),
      probe: () => null,
    })(req());
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.integrations).toEqual({ gmail: { configured: false } });
    expect(body.data.configuration.gmail).toBe(false);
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

describe('default API app (real wiring, process env)', () => {
  const saved = { ...process.env };

  beforeEach(() => {
    resetServerEnvCache();
    for (const key of Object.keys(process.env)) {
      if (
        /^(APP_|DATABASE_|SUPABASE_|NEXT_PUBLIC_|GEMINI_|AI_|LOG_LEVEL|HEALTH_|WORKER_|CORS_|GOOGLE_|ENCRYPTION_)/.test(
          key,
        )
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

  async function app() {
    const { createDefaultApiApp } = await import('./app');
    return createDefaultApiApp();
  }

  it('/health and /api/health report database and configuration status', async () => {
    const handler = await app();
    for (const path of ['/health', '/api/health']) {
      const res = await handler(new Request(`http://localhost${path}`));
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data).toMatchObject({
        status: 'degraded',
        service: 'zuilt-api',
        checks: { app: { status: 'up' }, database: { status: 'not_configured' } },
        configuration: { database: false, supabase: false, corsOrigins: false, gmail: false },
        integrations: { gmail: { configured: false } },
      });
    }
  });

  it('/api/health/live always answers up', async () => {
    const res = await (await app())(new Request('http://localhost/api/health/live'));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, data: { status: 'up' } });
  });

  it('unknown /api paths return the NOT_FOUND envelope', async () => {
    const res = await (await app())(new Request('http://localhost/api/nope'));
    expect(res.status).toBe(404);
    expect((await res.json()).error.code).toBe('NOT_FOUND');
  });

  it('protected routes need Supabase configured (CONFIG_ERROR, no details)', async () => {
    const res = await (await app())(new Request('http://localhost/api/me'));
    expect(res.status).toBe(500);
    expect((await res.json()).error).toMatchObject({
      code: 'CONFIG_ERROR',
      message: 'The service is not configured correctly.',
    });
  });
});
