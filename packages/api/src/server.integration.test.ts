/**
 * The whole backend as the web app sees it: real HTTP server, CORS, router, bearer
 * tokens (in-memory Supabase Auth stand-in) and real Postgres (RLS). Runs only with
 * TEST_DATABASE_URL (a THROWAWAY server; a fresh database is created and dropped).
 */
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadServerEnv } from '@zuilt/config';
import { createTestDatabase, type TestDatabase } from '@zuilt/db/testing';
import { createLogger } from '@zuilt/logger';
import { createApiApp } from './app';
import { startApiServer } from './server';
import { identityAdaptersFromEnv } from './services';
import { FakeAuth } from './test/fake-auth';

const baseUrl = process.env.TEST_DATABASE_URL;
const WEB = 'https://app.zuilt.test';

describe.skipIf(!baseUrl)('backend API over HTTP with database (TEST_DATABASE_URL)', () => {
  let db: TestDatabase;
  let auth: FakeAuth;
  let server: Server;
  let api: string;

  beforeAll(async () => {
    db = await createTestDatabase(baseUrl!, 'http_api');
    auth = new FakeAuth(() => db.sql);
    const env = loadServerEnv({ APP_URL: WEB, LOG_LEVEL: 'silent', CORS_ALLOWED_ORIGINS: WEB });
    const logger = createLogger({ level: 'silent' });
    server = startApiServer({
      port: 0,
      host: '127.0.0.1',
      logger,
      handler: createApiApp({
        logger: () => logger,
        env: () => env,
        sql: () => db.sql,
        auth: (request) => auth.gateway(request),
        identity: () => identityAdaptersFromEnv(env),
        allowedOrigins: () => [WEB],
      }),
    });
    await new Promise((r) => server.once('listening', r));
    api = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }, 60_000);

  afterAll(async () => {
    await new Promise((r) => server?.close(() => r(undefined)));
    await db?.drop();
  });

  it('browser flow: preflight, bearer-authenticated writes, active-workspace sync', async () => {
    const { token } = await auth.signUp('http@example.test', 'correct horse battery');
    const bearer = { authorization: `Bearer ${token}` };

    const preflight = await fetch(`${api}/api/workspaces`, {
      method: 'OPTIONS',
      headers: {
        origin: WEB,
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'authorization,content-type,x-zuilt-workspace',
      },
    });
    expect(preflight.status).toBe(204);

    const created = await fetch(`${api}/api/workspaces`, {
      method: 'POST',
      headers: { origin: WEB, 'content-type': 'application/json', ...bearer },
      body: JSON.stringify({ name: 'Over HTTP' }),
    });
    expect(created.status).toBe(201);
    expect(created.headers.get('access-control-allow-origin')).toBe(WEB);
    expect(created.headers.get('access-control-expose-headers')).toContain(
      'x-zuilt-active-workspace',
    );
    const workspaceId = (await created.json()).data.workspace.workspaceId as string;
    expect(created.headers.get('x-zuilt-active-workspace')).toBe(workspaceId);
    expect(created.headers.get('set-cookie')).toBeNull();

    // Server components call without Origin and send the preference header.
    const me = await fetch(`${api}/api/me`, {
      headers: { ...bearer, 'x-zuilt-workspace': workspaceId },
    });
    expect(me.status).toBe(200);
    expect((await me.json()).data).toMatchObject({ activeWorkspaceId: workspaceId });

    // Without a token: 401; with a forged token: 401; from a foreign origin: 403.
    expect((await fetch(`${api}/api/me`)).status).toBe(401);
    expect(
      (await fetch(`${api}/api/me`, { headers: { authorization: 'Bearer forged' } })).status,
    ).toBe(401);
    const evil = await fetch(`${api}/api/workspaces`, {
      method: 'POST',
      headers: { origin: 'https://evil.example', 'content-type': 'application/json', ...bearer },
      body: JSON.stringify({ name: 'Evil' }),
    });
    expect(evil.status).toBe(403);
    expect(evil.headers.get('access-control-allow-origin')).toBeNull();

    // Another user's token cannot read this workspace (membership checked under RLS).
    const { token: other } = await auth.signUp('http-other@example.test', 'correct horse battery');
    const peek = await fetch(`${api}/api/workspaces/${workspaceId}`, {
      headers: { authorization: `Bearer ${other}` },
    });
    expect(peek.status).toBe(404);
  });
});
