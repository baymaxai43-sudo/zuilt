/**
 * M10 API route tests: real handlers + real Postgres (RLS) + in-memory auth + the TEST-ONLY
 * FakeGoogle (nothing reaches Google). Covers authentication on every M10 route, "not
 * configured" answers, the Gmail OAuth round trip through the callback (redirect only, no
 * secrets in any response), isolation, origin checks, disconnect with revoke, follow-up
 * scheduling and the execution status on the application. Runs only with TEST_DATABASE_URL.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TestOnlyScriptedAiProvider } from '@zuilt/ai/testing';
import { loadServerEnv } from '@zuilt/config';
import { createTestDatabase, type TestDatabase } from '@zuilt/db/testing';
import { UnconfiguredPortfolioAdapter } from '@zuilt/identity';
import { createApprovalExecutionJobHandler } from '@zuilt/integrations';
import { FakeGoogle } from '@zuilt/integrations/testing';
import { createLogger } from '@zuilt/logger';
import { FakeAuth } from '../test/fake-auth';
import { ORIGIN, TestBrowser } from '../test/browser';
import { createRoutes, type Routes } from './routes';

const baseUrl = process.env.TEST_DATABASE_URL;

describe.skipIf(!baseUrl)('integration routes (TEST_DATABASE_URL)', () => {
  let db: TestDatabase;
  let auth: FakeAuth;
  let routes: Routes;
  let unconfigured: Routes;
  let seq = 0;
  const google = new FakeGoogle();
  const runtime = google.runtime();

  function build(configured: boolean): Routes {
    const env = loadServerEnv({ APP_URL: 'https://app.zuilt.test', LOG_LEVEL: 'silent' });
    return createRoutes({
      logger: () => createLogger({ level: 'silent' }),
      env: () => env,
      sql: () => db.sql,
      auth: (request) => auth.gateway(request),
      allowedOrigins: () => [ORIGIN],
      identity: () => ({
        ai: new TestOnlyScriptedAiProvider(() => ({ data: {} }), false),
        portfolio: { adapter: new UnconfiguredPortfolioAdapter() },
        storage: () => null,
      }),
      gmail: () => (configured ? runtime : null),
    });
  }

  async function signUp(label: string) {
    const email = `${label}-${++seq}@m10routes.test`;
    return { browser: await auth.client(email), email };
  }

  const callback = (r: Routes, query: Record<string, string>) =>
    r.gmailCallback(
      new Request(
        `http://localhost:4000/api/integrations/gmail/callback?${new URLSearchParams(query)}`,
      ),
    );

  beforeAll(async () => {
    db = await createTestDatabase(baseUrl!, 'm10routes');
    // This suite covers Ask first and explicit Autopilot; new campaigns start on Autopilot
    // (phase 5), which has its own suite.
    await db.sql`alter table public.campaigns disable trigger campaigns_autopilot_default`;
    auth = new FakeAuth(() => db.sql);
    routes = build(true);
    unconfigured = build(false);
  }, 60_000);

  afterAll(async () => {
    await db?.drop();
  });

  it('rejects unauthenticated access to every M10 route except the OAuth callback', async () => {
    const anon = new TestBrowser();
    const w = { workspaceId: crypto.randomUUID() };
    for (const res of await Promise.all([
      anon.call(routes.getIntegrations, { params: w }),
      anon.call(routes.connectGmail, { params: w, body: {} }),
      anon.call(routes.disconnectGmail, { params: w, body: {} }),
      anon.call(routes.scheduleFollowUp, {
        params: { ...w, applicationId: crypto.randomUUID() },
        body: { recipient: 'a@b.co', scheduledFor: new Date().toISOString() },
      }),
      anon.call(routes.cancelFollowUp, {
        params: { ...w, followUpId: crypto.randomUUID() },
        body: {},
      }),
    ])) {
      expect(res.status).toBe(401);
    }
    // The callback without a valid state only redirects back with an error.
    const res = await callback(routes, { state: 'forged-state-value-123456', code: 'x' });
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe(
      'https://app.zuilt.test/app/settings/integrations?gmail=error&reason=invalid_state',
    );
  });

  it('connects and disconnects Gmail through the API without exposing secrets', async () => {
    const owner = await signUp('owner');
    const outsider = await signUp('outsider');
    const ws = (await owner.browser.call(routes.createWorkspace, { body: { name: 'Ada' } })).body
      .data.workspace.workspaceId as string;
    await outsider.browser.call(routes.createWorkspace, { body: { name: 'Other' } });
    const w = { workspaceId: ws };

    // Not configured: the status says so and connecting answers 503.
    const off = await owner.browser.call(unconfigured.getIntegrations, { params: w });
    expect(off.body.data.gmail).toMatchObject({ status: 'not_configured', configured: false });
    const offConnect = await owner.browser.call(unconfigured.connectGmail, { params: w, body: {} });
    expect(offConnect.status).toBe(503);
    expect(offConnect.body.error!.details).toMatchObject({ reason: 'gmail_not_configured' });
    const offCallback = await callback(unconfigured, { state: 'x'.repeat(43), code: 'y' });
    expect(offCallback.headers.get('location')).toContain('reason=not_configured');

    expect((await outsider.browser.call(routes.getIntegrations, { params: w })).status).toBe(404);
    expect(
      (
        await owner.browser.call(routes.connectGmail, {
          params: w,
          body: {},
          headers: { origin: 'https://evil.example' },
        })
      ).status,
    ).toBe(403);
    expect(
      (await owner.browser.call(routes.connectGmail, { params: w, body: { x: 1 } })).status,
    ).toBe(400);

    const started = await owner.browser.call(routes.connectGmail, { params: w, body: {} });
    expect(started.status).toBe(200);
    const { code, state } = google.consent(started.body.data.authorizationUrl);
    const res = await callback(routes, { state, code });
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe(
      'https://app.zuilt.test/app/settings/integrations?gmail=connected',
    );
    expect(res.headers.get('referrer-policy')).toBe('no-referrer');

    const view = await owner.browser.call(routes.getIntegrations, { params: w });
    expect(view.body.data.gmail).toMatchObject({ status: 'connected', configured: true });
    const token = [...google.refreshTokens].at(-1)!;
    expect(JSON.stringify(view.body)).not.toContain(token);
    expect(JSON.stringify(started.body)).not.toMatch(/refresh|ya29/);

    // Declined consent comes back as an error, with only a slug.
    const again = await owner.browser.call(routes.connectGmail, { params: w, body: {} });
    const declined = google.consent(again.body.data.authorizationUrl);
    const denied = await callback(routes, { state: declined.state, error: 'access_denied' });
    expect(denied.headers.get('location')).toContain('gmail=error&reason=access_denied');

    const out = await owner.browser.call(routes.disconnectGmail, { params: w, body: {} });
    expect(out.status).toBe(200);
    expect(out.body.data).toMatchObject({ revoke: 'revoked', gmail: { status: 'not_connected' } });
    expect(google.revoked).toContain(token);
  });

  it('schedules and cancels follow-ups; the application shows what was sent', async () => {
    const owner = await signUp('sender');
    const ws = (await owner.browser.call(routes.createWorkspace, { body: { name: 'Bo' } })).body
      .data.workspace.workspaceId as string;
    const w = { workspaceId: ws };
    const started = await owner.browser.call(routes.connectGmail, { params: w, body: {} });
    const { code, state } = google.consent(started.body.data.authorizationUrl);
    await callback(routes, { state, code });

    const campaign = await owner.browser.call(routes.createCampaign, {
      params: w,
      body: { name: 'Frontend', targetRole: 'Frontend Developer' },
    });
    const campaignId = campaign.body.data.campaign.id as string;
    const url = `https://jobs.acme.com/r${++seq}`;
    const [opp] = await db.sql<{ id: string }[]>`
      insert into public.opportunities (
        workspace_id, campaign_id, title, company, application_url, source_url, source_host,
        source_provider, retrieved_via, verification, fetched_at, url_key, fingerprint
      ) values (${ws}, ${campaignId}, 'Frontend Engineer', 'Acme', ${url}, ${url}, 'jobs.acme.com',
        'serper', 'listing_page', 'verified', now(), ${url}, ${url}) returning id`;
    const created = await owner.browser.call(routes.createApplication, {
      params: { ...w, campaignId },
      body: { opportunityId: opp!.id },
    });
    const a = { ...w, applicationId: created.body.data.application.id as string };
    await owner.browser.call(routes.saveApplicationDocument, {
      params: a,
      body: { kind: 'outreach_message', text: 'Subject: Hello\n\nDear team,\n\nHi.\n\nAda' },
    });
    const asked = await owner.browser.call(routes.requestApplicationApproval, {
      params: a,
      body: { actionType: 'send_email', destination: 'hr@acme.com' },
    });
    await owner.browser.call(routes.decideApproval, {
      params: { ...w, approvalId: asked.body.data.approval.id },
      body: { decision: 'approve' },
    });
    let detail = await owner.browser.call(routes.getApplication, { params: a });
    expect(detail.body.data.capabilities).toMatchObject({ emailSending: true });
    expect(detail.body.data.approvals[0].execution).toMatchObject({ status: 'queued' });

    const handler = createApprovalExecutionJobHandler({ sql: db.sql, gmail: () => runtime });
    const jobs = await db.sql<{ id: string; lease_token: string }[]>`
      select * from private.claim_background_jobs('routes-test', 5, 60)`;
    for (const j of jobs) {
      await handler.handle(
        { id: j.id, leaseToken: j.lease_token },
        { signal: new AbortController().signal, log: () => {} },
      );
      await db.sql`select private.complete_background_job(${j.id}, ${j.lease_token})`;
    }
    detail = await owner.browser.call(routes.getApplication, { params: a });
    expect(detail.body.data.approvals[0]).toMatchObject({
      executionStatus: 'succeeded',
      execution: { status: 'sent', provider: 'gmail' },
    });
    expect(google.sent.at(-1)!.headers.to).toBe('hr@acme.com');

    await owner.browser.call(routes.saveApplicationDocument, {
      params: a,
      body: { kind: 'follow_up_message', text: 'Hello again.' },
    });
    const bad = await owner.browser.call(routes.scheduleFollowUp, {
      params: a,
      body: { recipient: 'not-an-email', scheduledFor: 'tomorrow' },
    });
    expect(bad.status).toBe(400);
    const follow = await owner.browser.call(routes.scheduleFollowUp, {
      params: a,
      body: {
        recipient: 'hr@acme.com',
        scheduledFor: new Date(Date.now() + 86_400_000).toISOString(),
      },
    });
    expect(follow.status).toBe(201);
    expect(follow.body.data.followUp).toMatchObject({
      status: 'awaiting_approval',
      canCancel: true,
    });
    detail = await owner.browser.call(routes.getApplication, { params: a });
    expect(detail.body.data.followUps).toHaveLength(1);
    const cancelled = await owner.browser.call(routes.cancelFollowUp, {
      params: { ...w, followUpId: follow.body.data.followUp.id },
      body: {},
    });
    expect(cancelled.body.data.followUp.status).toBe('cancelled');
    const twice = await owner.browser.call(routes.cancelFollowUp, {
      params: { ...w, followUpId: follow.body.data.followUp.id },
      body: {},
    });
    expect(twice.status).toBe(409);
  });
});
