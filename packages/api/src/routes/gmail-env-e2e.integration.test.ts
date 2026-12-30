/**
 * M10 end-to-end: Gmail works from nothing but the four environment variables.
 *
 * The backend is built the way Rumpty builds it — the real services read from process.env
 * (GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_OAUTH_REDIRECT_URI, ENCRYPTION_KEY, plus
 * APP_URL) and the real router serves real paths. Only three things are substituted: the
 * database (a throwaway one), Supabase Auth (in memory) and Google itself (the TEST-ONLY
 * FakeGoogle behind the global fetch, so nothing reaches Google).
 *
 * Flow: /health says Gmail is configured → connect → Google consent → callback on
 * /api/integrations/gmail/callback → back to the web app → request and approve an email →
 * the worker's job handler (built from the same env, as apps/worker/src/main.ts builds it)
 * sends it → then Google expires the refresh token (what an OAuth app in Testing mode does
 * after 7 days): the next email waits, the member is asked to reconnect, and after
 * reconnecting it is sent once.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createTestDatabase, type TestDatabase } from '@zuilt/db/testing';
import { FAKE_CLIENT, FakeGoogle } from '@zuilt/integrations/testing';
import { FakeAuth } from '../test/fake-auth';
import { ORIGIN, type TestBrowser } from '../test/browser';
import type { RouteHandler } from '../handler';

const baseUrl = process.env.TEST_DATABASE_URL;
const WEB_APP = 'https://web.zuilt.test';

describe.skipIf(!baseUrl)('Gmail end to end from env vars only (TEST_DATABASE_URL)', () => {
  let db: TestDatabase;
  let auth: FakeAuth;
  let app: RouteHandler;
  let runJobs: () => Promise<number>;
  const google = new FakeGoogle();
  const saved = { ...process.env };
  const encryptionKey = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64');

  beforeAll(async () => {
    db = await createTestDatabase(baseUrl!, 'gmaile2e');
    // This suite covers Ask first and explicit Autopilot; new campaigns start on Autopilot
    // (phase 5), which has its own suite.
    await db.sql`alter table public.campaigns disable trigger campaigns_autopilot_default`;
    auth = new FakeAuth(() => db.sql);

    for (const k of Object.keys(process.env)) {
      if (/^(APP_|GOOGLE_|ENCRYPTION_|CORS_|GEMINI_|SUPABASE_|NEXT_PUBLIC_)/.test(k)) {
        delete process.env[k];
      }
    }
    Object.assign(process.env, {
      LOG_LEVEL: 'silent',
      APP_URL: WEB_APP,
      CORS_ALLOWED_ORIGINS: ORIGIN,
      GOOGLE_CLIENT_ID: FAKE_CLIENT.clientId,
      GOOGLE_CLIENT_SECRET: FAKE_CLIENT.clientSecret,
      GOOGLE_OAUTH_REDIRECT_URI: FAKE_CLIENT.redirectUri,
      ENCRYPTION_KEY: encryptionKey,
    });
    vi.stubGlobal('fetch', google.fetch);
    vi.resetModules();

    const config = await import('@zuilt/config');
    config.resetServerEnvCache();
    const { defaultServices } = await import('../services');
    const { createApiApp } = await import('../app');
    const { defaultHealthDeps } = await import('../health');
    const { sqlProbe } = await import('@zuilt/db');
    const { createApprovalExecutionJobHandler, gmailRuntimeFromEnv } =
      await import('@zuilt/integrations');

    // Real env-driven services; only the database and Supabase Auth are swapped.
    app = createApiApp(
      {
        ...defaultServices,
        sql: () => db.sql,
        auth: (request) => auth.gateway(request),
      },
      { ...defaultHealthDeps, probe: () => sqlProbe(db.sql) },
    );

    // Built exactly as apps/worker/src/main.ts builds it.
    const gmailRuntime = gmailRuntimeFromEnv(config.getServerEnv());
    const handler = createApprovalExecutionJobHandler({
      sql: db.sql,
      gmail: () => gmailRuntime,
      sleep: async () => {},
    });
    runJobs = async () => {
      const jobs = await db.sql<{ id: string; lease_token: string }[]>`
        select * from private.claim_background_jobs('e2e-worker', 10, 60)`;
      for (const j of jobs) {
        await handler.handle(
          { id: j.id, leaseToken: j.lease_token },
          { signal: new AbortController().signal, log: () => {} },
        );
        await db.sql`select private.complete_background_job(${j.id}, ${j.lease_token})`;
      }
      return jobs.length;
    };
  }, 60_000);

  afterAll(async () => {
    vi.unstubAllGlobals();
    process.env = { ...saved };
    (await import('@zuilt/config')).resetServerEnvCache();
    vi.resetModules();
    await db?.drop();
  });

  const call = (browser: TestBrowser, method: string, path: string, body?: unknown) =>
    browser.call(app, { method, path, body });

  /** What the member's browser does at Google: consent, then follow the redirect. */
  async function consentAndReturn(authorizationUrl: string) {
    const { code, state } = google.consent(authorizationUrl);
    const redirect = new URL(FAKE_CLIENT.redirectUri);
    redirect.searchParams.set('code', code);
    redirect.searchParams.set('state', state);
    return app(new Request(redirect));
  }

  async function approvedEmail(browser: TestBrowser, ws: string, n: number) {
    const campaign = await call(browser, 'POST', `/api/workspaces/${ws}/campaigns`, {
      name: `Frontend ${n}`,
      targetRole: 'Frontend Developer',
    });
    const campaignId = campaign.body.data.campaign.id as string;
    const url = `https://jobs.acme.com/e2e-${n}`;
    const [opp] = await db.sql<{ id: string }[]>`
      insert into public.opportunities (
        workspace_id, campaign_id, title, company, application_url, source_url, source_host,
        source_provider, retrieved_via, verification, fetched_at, url_key, fingerprint
      ) values (${ws}, ${campaignId}, 'Frontend Engineer', ${`Acme ${n}`}, ${url}, ${url}, 'jobs.acme.com',
        'serper', 'listing_page', 'verified', now(), ${url}, ${url}) returning id`;
    const created = await call(
      browser,
      'POST',
      `/api/workspaces/${ws}/campaigns/${campaignId}/applications`,
      { opportunityId: opp!.id },
    );
    expect(created.status).toBe(201);
    const appPath = `/api/workspaces/${ws}/applications/${created.body.data.application.id}`;
    const text = `Subject: Frontend Engineer ${n}\n\nDear team,\n\nI would love to help (${n}).\n\nAda`;
    await call(browser, 'POST', `${appPath}/documents`, { kind: 'outreach_message', text });
    const asked = await call(browser, 'POST', `${appPath}/approvals`, {
      actionType: 'send_email',
      // One email per company and no repeat recipients (phase 4 guardrails).
      destination: `hr@acme${n}.com`,
    });
    expect(asked.status).toBe(201);
    const decided = await call(
      browser,
      'POST',
      `/api/workspaces/${ws}/approvals/${asked.body.data.approval.id}/decision`,
      { decision: 'approve' },
    );
    expect(decided.status).toBe(200);
    return { appPath, approvalId: asked.body.data.approval.id as string };
  }

  it('connect → callback → send works with only the env vars; an expired token waits for reconnect', async () => {
    // Health reports Gmail configured (a boolean, no values).
    const health = await app(new Request('http://localhost:4000/health'));
    const healthText = await health.text();
    expect(JSON.parse(healthText).data.integrations).toEqual({ gmail: { configured: true } });
    expect(healthText).not.toContain(FAKE_CLIENT.clientSecret);
    expect(healthText).not.toContain(encryptionKey);

    const owner = await auth.client('ada@gmail-e2e.test');
    const created = await call(owner, 'POST', '/api/workspaces', { name: 'Ada' });
    const ws = created.body.data.workspace.workspaceId as string;

    let status = await call(owner, 'GET', `/api/workspaces/${ws}/integrations`);
    expect(status.body.data.gmail).toMatchObject({ configured: true, status: 'not_connected' });

    // Connect: Google's consent screen, asking for gmail.send only, back to the env redirect.
    const started = await call(
      owner,
      'POST',
      `/api/workspaces/${ws}/integrations/gmail/connect`,
      {},
    );
    expect(started.status).toBe(200);
    const authUrl = new URL(started.body.data.authorizationUrl);
    expect(authUrl.origin).toBe('https://accounts.google.com');
    expect(authUrl.searchParams.get('client_id')).toBe(FAKE_CLIENT.clientId);
    expect(authUrl.searchParams.get('redirect_uri')).toBe(FAKE_CLIENT.redirectUri);
    expect(authUrl.searchParams.get('scope')).toBe('https://www.googleapis.com/auth/gmail.send');

    // Callback on /api/integrations/gmail/callback sends the member back to the web app.
    const back = await consentAndReturn(authUrl.toString());
    expect(back.status).toBe(303);
    expect(back.headers.get('location')).toBe(
      `${WEB_APP}/app/settings/integrations?gmail=connected`,
    );
    status = await call(owner, 'GET', `/api/workspaces/${ws}/integrations`);
    expect(status.body.data.gmail).toMatchObject({ configured: true, status: 'connected' });
    expect(JSON.stringify(status.body)).not.toMatch(/1\/\/refresh|ya29\./);

    // The stored refresh token is encrypted with ENCRYPTION_KEY, never plaintext.
    const stored = await db.sql<{ v: string }[]>`
      select row_to_json(k)::text as v from public.integration_credentials k`;
    expect(stored).toHaveLength(1);
    for (const t of google.refreshTokens) expect(stored[0]!.v).not.toContain(t);

    // Approve an email; the worker sends exactly that email, once.
    const first = await approvedEmail(owner, ws, 1);
    expect(await runJobs()).toBeGreaterThan(0);
    expect(google.sent).toHaveLength(1);
    expect(google.sent[0]!.headers.to).toBe('hr@acme1.com');
    expect(google.sent[0]!.headers.subject).toBe('Frontend Engineer 1');
    expect(google.sent[0]!.text).toContain('I would love to help (1).');
    let detail = await call(owner, 'GET', first.appPath);
    expect(detail.body.data.approvals[0]).toMatchObject({
      executionStatus: 'succeeded',
      execution: { status: 'sent', provider: 'gmail' },
    });
    await runJobs();
    expect(google.sent).toHaveLength(1);

    // Google expires the refresh token (Testing-mode apps: 7 days) → invalid_grant.
    google.refreshBehaviours.push({
      kind: 'status',
      status: 400,
      body: { error: 'invalid_grant', error_description: 'Token has been expired or revoked.' },
    });
    const second = await approvedEmail(owner, ws, 2);
    await runJobs();
    expect(google.sent).toHaveLength(1);
    const [waiting] = await db.sql<{ status: string; last_error: string | null }[]>`
      select status, last_error from public.approval_executions where approval_id = ${second.approvalId}`;
    expect(waiting).toMatchObject({
      status: 'waiting_for_connection',
      last_error: 'gmail_reconnect_required',
    });
    status = await call(owner, 'GET', `/api/workspaces/${ws}/integrations`);
    expect(status.body.data.gmail).toMatchObject({
      configured: true,
      status: 'reconnect_required',
    });

    // Reconnect through the same flow; the waiting email is then sent once.
    const again = await call(owner, 'POST', `/api/workspaces/${ws}/integrations/gmail/connect`, {});
    const back2 = await consentAndReturn(again.body.data.authorizationUrl);
    expect(back2.headers.get('location')).toBe(
      `${WEB_APP}/app/settings/integrations?gmail=connected`,
    );
    await runJobs();
    expect(google.sent).toHaveLength(2);
    expect(google.sent[1]!.text).toContain('I would love to help (2).');
    detail = await call(owner, 'GET', second.appPath);
    expect(detail.body.data.approvals[0]).toMatchObject({ executionStatus: 'succeeded' });
    await runJobs();
    expect(google.sent).toHaveLength(2);
  });
});
