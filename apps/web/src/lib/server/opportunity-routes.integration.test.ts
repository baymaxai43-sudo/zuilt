/**
 * M8 API route tests: real handlers + real Postgres (RLS) + in-memory auth. The worker
 * side runs the real discovery job handler with a TEST-ONLY simulated search provider.
 * Runs only with TEST_DATABASE_URL.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadServerEnv } from '@zuilt/config';
import { createTestDatabase, type TestDatabase } from '@zuilt/db/testing';
import { UnconfiguredPortfolioAdapter } from '@zuilt/identity';
import { TestOnlyMemoryStorage, TestOnlyStubAiProvider } from '@zuilt/identity/testing';
import { createLogger } from '@zuilt/logger';
import { createDiscoveryJobHandler } from '@zuilt/opportunities';
import {
  NO_PAGES,
  simulatedResult,
  TestOnlySimulatedSearchProvider,
} from '@zuilt/opportunities/testing';
import { FakeAuth } from '@/test/fake-auth';
import { TestBrowser } from '@/test/browser';
import { createRoutes, type Routes } from './routes';

const baseUrl = process.env.TEST_DATABASE_URL;

describe.skipIf(!baseUrl)('opportunity routes (TEST_DATABASE_URL)', () => {
  let db: TestDatabase;
  let auth: FakeAuth;
  let routes: Routes;
  let seq = 0;

  async function signUp(label: string) {
    const browser = new TestBrowser();
    const email = `${label}-${++seq}@m8.test`;
    expect(
      (await browser.call(routes.register, { body: { email, password: 'correct horse battery' } }))
        .status,
    ).toBe(201);
    await auth.confirm(email);
    return { browser, email };
  }

  async function runWorkerOnce() {
    const handler = createDiscoveryJobHandler({
      sql: db.sql,
      deps: {
        search: new TestOnlySimulatedSearchProvider(() => [
          simulatedResult({ url: 'https://jobs.acme.com/1' }),
        ]),
        pages: NO_PAGES,
      },
    });
    const jobs = await db.sql<
      { id: string; type: string; payload: unknown; attempt: number; lease_token: string }[]
    >`
      select * from private.claim_background_jobs('route-test', 5, 60)`;
    for (const job of jobs) {
      await handler.handle(
        { ...job, leaseToken: job.lease_token },
        { signal: new AbortController().signal, log: () => {} },
      );
      await db.sql`select private.complete_background_job(${job.id}, ${job.lease_token})`;
    }
    return jobs.length;
  }

  beforeAll(async () => {
    db = await createTestDatabase(baseUrl!, 'm8routes');
    auth = new FakeAuth(() => db.sql);
    const storage = new TestOnlyMemoryStorage();
    const env = loadServerEnv({ APP_URL: 'http://localhost:3000', LOG_LEVEL: 'silent' });
    routes = createRoutes({
      logger: () => createLogger({ level: 'silent' }),
      env: () => env,
      sql: () => db.sql,
      auth: (cookies) => auth.gateway(cookies),
      identity: () => ({
        ai: new TestOnlyStubAiProvider(() => ({}), false),
        portfolio: { adapter: new UnconfiguredPortfolioAdapter() },
        storage: (token) => (token ? storage : null),
      }),
    });
  }, 60_000);

  afterAll(async () => {
    await db?.drop();
  });

  it('rejects unauthenticated access to every M8 route', async () => {
    const anon = new TestBrowser();
    const c = { workspaceId: crypto.randomUUID(), campaignId: crypto.randomUUID() };
    for (const res of await Promise.all([
      anon.call(routes.listCampaignOpportunities, { params: c }),
      anon.call(routes.requestOpportunityDiscovery, { params: c, body: {} }),
      anon.call(routes.setOpportunityStatus, {
        params: { workspaceId: c.workspaceId, opportunityId: crypto.randomUUID() },
        body: { status: 'shortlisted' },
      }),
    ])) {
      expect(res.status).toBe(401);
    }
  });

  it('request discovery, list results, triage — with isolation and same-origin checks', async () => {
    const owner = await signUp('owner');
    const outsider = await signUp('outsider');
    const ws = (await owner.browser.call(routes.createWorkspace, { body: { name: 'Ada' } })).body
      .data.workspace.workspaceId as string;
    await outsider.browser.call(routes.createWorkspace, { body: { name: 'Other' } });
    const created = await owner.browser.call(routes.createCampaign, {
      params: { workspaceId: ws },
      body: { name: 'Frontend', targetRole: 'Frontend Developer', workArrangements: ['remote'] },
    });
    const c = { workspaceId: ws, campaignId: created.body.data.campaign.id as string };

    const empty = await owner.browser.call(routes.listCampaignOpportunities, { params: c });
    expect(empty.status).toBe(200);
    expect(empty.body.data).toEqual({ opportunities: [], latestRun: null, research: [] });

    const crossSite = await owner.browser.call(routes.requestOpportunityDiscovery, {
      params: c,
      body: {},
      headers: { origin: 'https://evil.example' },
    });
    expect(crossSite.status).toBe(403);
    const badBody = await owner.browser.call(routes.requestOpportunityDiscovery, {
      params: c,
      body: { query: 'anything' },
    });
    expect(badBody.status).toBe(400);

    const started = await owner.browser.call(routes.requestOpportunityDiscovery, {
      params: c,
      body: {},
    });
    expect(started.status).toBe(202);
    expect(started.body.data.run).toMatchObject({ status: 'queued', trigger: 'manual' });
    const twice = await owner.browser.call(routes.requestOpportunityDiscovery, {
      params: c,
      body: {},
    });
    expect(twice.status).toBe(409);
    expect(twice.body.error!.details).toMatchObject({ reason: 'discovery_in_progress' });

    expect(await runWorkerOnce()).toBe(1);
    const listed = await owner.browser.call(routes.listCampaignOpportunities, { params: c });
    expect(listed.body.data.latestRun).toMatchObject({ status: 'completed', counts: { new: 1 } });
    const [opp] = listed.body.data.opportunities;
    expect(opp).toMatchObject({
      company: 'Acme',
      sourceUrl: 'https://jobs.acme.com/1',
      verification: 'unverified',
      match: { method: 'rules' },
    });

    const outside = await outsider.browser.call(routes.listCampaignOpportunities, { params: c });
    expect(outside.status).toBe(404);
    const outsideStatus = await outsider.browser.call(routes.setOpportunityStatus, {
      params: { workspaceId: ws, opportunityId: opp.id },
      body: { status: 'dismissed' },
    });
    expect(outsideStatus.status).toBe(404);

    const invalid = await owner.browser.call(routes.setOpportunityStatus, {
      params: { workspaceId: ws, opportunityId: opp.id },
      body: { status: 'applied' },
    });
    expect(invalid.status).toBe(400);
    const shortlisted = await owner.browser.call(routes.setOpportunityStatus, {
      params: { workspaceId: ws, opportunityId: opp.id },
      body: { status: 'shortlisted' },
    });
    expect(shortlisted.status).toBe(200);
    expect(shortlisted.body.data.opportunity.status).toBe('shortlisted');

    const campaigns = await owner.browser.call(routes.listCampaigns, {
      params: { workspaceId: ws },
    });
    expect(campaigns.body.data.campaigns[0].progress).toMatchObject({
      opportunitiesDiscovered: 1,
      applicationsPrepared: null,
    });
    expect(campaigns.body.data.campaigns[0].progress.lastExecutionAt).not.toBeNull();
  });
});
