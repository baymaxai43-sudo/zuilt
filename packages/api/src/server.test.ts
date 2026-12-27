import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadServerEnv } from '@zuilt/config';
import { createLogger } from '@zuilt/logger';
import { createApiApp } from './app';
import { MAX_BODY_BYTES, parsePort, startApiServer } from './server';
import type { ApiServices } from './services';

const WEB = 'https://app.zuilt.test';
const unused = (): never => {
  throw new Error('database must not be touched');
};
const services: ApiServices = {
  logger: () => createLogger({ level: 'silent' }),
  env: () => loadServerEnv({ LOG_LEVEL: 'silent' }),
  sql: unused,
  identity: unused,
  auth: () => ({ getUser: async () => null, getAccessToken: async () => null }),
  allowedOrigins: () => [WEB],
};

describe('parsePort', () => {
  it('returns undefined when unset or invalid and parses valid ports', () => {
    expect(parsePort(undefined)).toBeUndefined();
    expect(parsePort('')).toBeUndefined();
    expect(parsePort('abc')).toBeUndefined();
    expect(parsePort('70000')).toBeUndefined();
    expect(parsePort('10000')).toBe(10000);
  });
});

describe('API over HTTP (node:http adapter)', () => {
  let server: Server;
  let base: string;

  beforeAll(async () => {
    server = startApiServer({
      port: 0,
      host: '127.0.0.1',
      logger: services.logger(),
      handler: createApiApp(services, {
        env: services.env,
        probe: () => ({ ping: async () => {}, latestMigration: async () => '20261229000000' }),
      }),
    });
    await new Promise((r) => server.once('listening', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise((r) => server.close(() => r(undefined)));
  });

  it('GET /health answers 200 with database and configuration status', async () => {
    const res = await fetch(`${base}/health`);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const body = await res.json();
    expect(body.data).toMatchObject({
      status: 'ok',
      service: 'zuilt-api',
      checks: { database: { status: 'up', migration: '20261229000000' } },
    });
    expect(body.data.configuration).toHaveProperty('corsOrigins');
  });

  it('answers a CORS preflight from the web origin and refuses others', async () => {
    const ok = await fetch(`${base}/api/workspaces`, {
      method: 'OPTIONS',
      headers: {
        origin: WEB,
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'authorization,content-type',
      },
    });
    expect(ok.status).toBe(204);
    expect(ok.headers.get('access-control-allow-origin')).toBe(WEB);
    const evil = await fetch(`${base}/api/workspaces`, {
      method: 'OPTIONS',
      headers: { origin: 'https://evil.example', 'access-control-request-method': 'POST' },
    });
    expect(evil.status).toBe(403);
    expect(evil.headers.get('access-control-allow-origin')).toBeNull();
  });

  it('returns 401 with CORS headers for a cross-origin call without a valid token', async () => {
    const res = await fetch(`${base}/api/me`, {
      headers: { origin: WEB, authorization: 'Bearer not-valid' },
    });
    expect(res.status).toBe(401);
    expect(res.headers.get('access-control-allow-origin')).toBe(WEB);
    expect((await res.json()).error.code).toBe('UNAUTHENTICATED');
  });

  it('refuses cross-site writes and oversized bodies', async () => {
    const evil = await fetch(`${base}/api/workspaces`, {
      method: 'POST',
      headers: { origin: 'https://evil.example', 'content-type': 'application/json' },
      body: '{}',
    });
    expect(evil.status).toBe(403);
    const big = await fetch(`${base}/api/workspaces`, {
      method: 'POST',
      headers: { origin: WEB, 'content-type': 'application/json' },
      body: 'x'.repeat(MAX_BODY_BYTES + 1),
    });
    expect(big.status).toBe(413);
  });

  it('answers HEAD without a body and unknown paths with the 404 envelope', async () => {
    const head = await fetch(`${base}/health`, { method: 'HEAD' });
    expect(head.status).toBe(200);
    expect(await head.text()).toBe('');
    const missing = await fetch(`${base}/nope`);
    expect(missing.status).toBe(404);
    expect((await missing.json()).error.code).toBe('NOT_FOUND');
  });
});
