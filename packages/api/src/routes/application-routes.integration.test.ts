/**
 * M9 API route tests: real handlers + real Postgres (RLS) + in-memory auth + a TEST-ONLY
 * scripted AI provider. Covers authentication, same-origin writes, strict bodies,
 * workspace isolation, drafting (configured and not configured), approvals in ask-first
 * and Autopilot modes, tracking and the list endpoints. Runs only with TEST_DATABASE_URL.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TestOnlyScriptedAiProvider } from '@zuilt/ai/testing';
import { loadServerEnv } from '@zuilt/config';
import { createTestDatabase, type TestDatabase } from '@zuilt/db/testing';
import { UnconfiguredPortfolioAdapter } from '@zuilt/identity';
import { TestOnlyMemoryStorage } from '@zuilt/identity/testing';
import { createLogger } from '@zuilt/logger';
import { FakeAuth } from '../test/fake-auth';
import { ORIGIN, TestBrowser } from '../test/browser';
import { createRoutes, type Routes } from './routes';

const baseUrl = process.env.TEST_DATABASE_URL;

describe.skipIf(!baseUrl)('application routes (TEST_DATABASE_URL)', () => {
  let db: TestDatabase;
  let auth: FakeAuth;
  let routes: Routes;
  let unconfigured: Routes;
  let seq = 0;

  const ai = new TestOnlyScriptedAiProvider((request) => {
    const prompt = request.messages[1]!.content;
    const ref = /\[(S\d+)\] \(skill/.exec(prompt)?.[1] ?? 'S1';
    return {
      data: {
        paragraphs: [
          { text: 'I am applying for the Frontend Engineer role at Acme.', refs: [] },
          { text: 'I build interfaces with React.', refs: [ref] },
          { text: 'I hold a PhD from Oxford.', refs: [ref] },
        ],
      },
    };
  });

  async function signUp(label: string) {
    const email = `${label}-${++seq}@m9routes.test`;
    return { browser: await auth.client(email), email };
  }

  async function insertOpportunity(workspaceId: string, campaignId: string) {
    const n = ++seq;
    const url = `https://jobs.acme.com/${n}`;
    const [row] = await db.sql<{ id: string }[]>`
      insert into public.opportunities (
        workspace_id, campaign_id, title, company, application_url, source_url, source_host,
        source_provider, retrieved_via, verification, fetched_at, url_key, fingerprint
      ) values (
        ${workspaceId}, ${campaignId}, 'Frontend Engineer', 'Acme', ${url}, ${url}, 'jobs.acme.com',
        'serper', 'listing_page', 'verified', now(), ${`k${n}`}, ${`f${n}`}
      ) returning id`;
    return row!.id;
  }

  function build(configured: boolean): Routes {
    const storage = new TestOnlyMemoryStorage();
    const env = loadServerEnv({ APP_URL: 'http://localhost:3000', LOG_LEVEL: 'silent' });
    return createRoutes({
      logger: () => createLogger({ level: 'silent' }),
      env: () => env,
      sql: () => db.sql,
      auth: (request) => auth.gateway(request),
      allowedOrigins: () => [ORIGIN],
      identity: () => ({
        ai: configured ? ai : new TestOnlyScriptedAiProvider(() => ({ data: {} }), false),
        portfolio: { adapter: new UnconfiguredPortfolioAdapter() },
        storage: (token) => (token ? storage : null),
      }),
    });
  }

  beforeAll(async () => {
    db = await createTestDatabase(baseUrl!, 'm9routes');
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

  it('rejects unauthenticated access to every M9 route', async () => {
    const anon = new TestBrowser();
    const w = { workspaceId: crypto.randomUUID() };
    const a = { ...w, applicationId: crypto.randomUUID() };
    const p = { ...w, approvalId: crypto.randomUUID() };
    for (const res of await Promise.all([
      anon.call(routes.listApplications, { params: w }),
      anon.call(routes.listApprovals, { params: w }),
      anon.call(routes.createApplication, {
        params: { ...w, campaignId: crypto.randomUUID() },
        body: { opportunityId: crypto.randomUUID() },
      }),
      anon.call(routes.getApplication, { params: a }),
      anon.call(routes.updateApplication, { method: 'PATCH', params: a, body: { notes: null } }),
      anon.call(routes.setApplicationCv, {
        method: 'PUT',
        params: a,
        body: { cvId: crypto.randomUUID() },
      }),
      anon.call(routes.generateApplicationDocument, { params: a, body: { kind: 'cover_letter' } }),
      anon.call(routes.saveApplicationDocument, {
        params: a,
        body: { kind: 'cover_letter', text: 'x' },
      }),
      anon.call(routes.requestApplicationApproval, {
        params: a,
        body: { actionType: 'submit_application' },
      }),
      anon.call(routes.setApplicationStage, { params: a, body: { stage: 'applied' } }),
      anon.call(routes.decideApproval, { params: p, body: { decision: 'approve' } }),
      anon.call(routes.cancelApproval, { params: p, body: {} }),
    ])) {
      expect(res.status).toBe(401);
    }
  });

  it('prepares, drafts, asks, approves and tracks — with isolation and origin checks', async () => {
    const owner = await signUp('owner');
    const outsider = await signUp('outsider');
    const ws = (await owner.browser.call(routes.createWorkspace, { body: { name: 'Ada' } })).body
      .data.workspace.workspaceId as string;
    await outsider.browser.call(routes.createWorkspace, { body: { name: 'Other' } });
    await owner.browser.call(routes.addFact, {
      params: { workspaceId: ws },
      body: { category: 'skill', value: { name: 'React' } },
    });
    const campaign = await owner.browser.call(routes.createCampaign, {
      params: { workspaceId: ws },
      body: { name: 'Frontend', targetRole: 'Frontend Developer' },
    });
    const c = { workspaceId: ws, campaignId: campaign.body.data.campaign.id as string };
    const opp = await insertOpportunity(ws, c.campaignId);

    const crossSite = await owner.browser.call(routes.createApplication, {
      params: c,
      body: { opportunityId: opp },
      headers: { origin: 'https://evil.example' },
    });
    expect(crossSite.status).toBe(403);
    expect(
      (
        await owner.browser.call(routes.createApplication, {
          params: c,
          body: { opportunityId: opp, x: 1 },
        })
      ).status,
    ).toBe(400);
    const created = await owner.browser.call(routes.createApplication, {
      params: c,
      body: { opportunityId: opp },
    });
    expect(created.status).toBe(201);
    const a = { workspaceId: ws, applicationId: created.body.data.application.id as string };
    expect(
      (
        await owner.browser.call(routes.createApplication, {
          params: c,
          body: { opportunityId: opp },
        })
      ).status,
    ).toBe(409);

    expect((await outsider.browser.call(routes.getApplication, { params: a })).status).toBe(404);
    expect(
      (
        await outsider.browser.call(routes.generateApplicationDocument, {
          params: a,
          body: { kind: 'cover_letter' },
        })
      ).status,
    ).toBe(404);
    expect(
      (await owner.browser.call(routes.getApplication, { params: { ...a, applicationId: 'nope' } }))
        .status,
    ).toBe(404);

    // Not configured: 503 with an honest reason, nothing written.
    const off = await owner.browser.call(unconfigured.generateApplicationDocument, {
      params: a,
      body: { kind: 'cover_letter' },
    });
    expect(off.status).toBe(503);
    expect(off.body.error!.details).toMatchObject({ reason: 'ai_not_configured' });

    expect(
      (
        await owner.browser.call(routes.generateApplicationDocument, {
          params: a,
          body: { kind: 'answers' },
        })
      ).status,
    ).toBe(400);
    const drafted = await owner.browser.call(routes.generateApplicationDocument, {
      params: a,
      body: { kind: 'cover_letter', instructions: 'Keep it short.' },
    });
    expect(drafted.status).toBe(201);
    expect(drafted.body.data.document).toMatchObject({
      kind: 'cover_letter',
      version: 1,
      groundingStatus: 'needs_review',
    });
    expect(drafted.body.data.document.body).not.toContain('Oxford');
    expect(drafted.body.data.document.grounding.removed[0].text).toContain('Oxford');

    const detail = await owner.browser.call(routes.getApplication, { params: a });
    expect(detail.body.data).toMatchObject({
      capabilities: { aiConfigured: true, externalExecution: false },
      approvalPreview: { submit_application: { required: true, reason: 'approval_mode' } },
      application: { stage: 'draft' },
    });

    const asked = await owner.browser.call(routes.requestApplicationApproval, {
      params: a,
      body: { actionType: 'submit_application' },
    });
    expect(asked.status).toBe(201);
    expect(asked.body.data.approval).toMatchObject({ status: 'pending', canDecide: true });
    const pending = await owner.browser.call(routes.listApprovals, { params: { workspaceId: ws } });
    expect(pending.body.data.approvals).toHaveLength(1);
    expect(pending.body.data.approvals[0]).toMatchObject({
      opportunityTitle: 'Frontend Engineer',
      campaignName: 'Frontend',
    });
    expect(
      (await outsider.browser.call(routes.listApprovals, { params: { workspaceId: ws } })).status,
    ).toBe(404);

    const p = { workspaceId: ws, approvalId: asked.body.data.approval.id as string };
    expect(
      (await owner.browser.call(routes.decideApproval, { params: p, body: { decision: 'yes' } }))
        .status,
    ).toBe(400);
    const approved = await owner.browser.call(routes.decideApproval, {
      params: p,
      body: { decision: 'approve', note: 'Looks good.' },
    });
    expect(approved.body.data.approval).toMatchObject({
      status: 'approved',
      authorizationKind: 'user_approval',
      executionStatus: 'not_started',
    });
    const again = await owner.browser.call(routes.decideApproval, {
      params: p,
      body: { decision: 'reject' },
    });
    expect(again.status).toBe(409);
    expect(
      (await owner.browser.call(routes.listApprovals, { params: { workspaceId: ws } })).body.data
        .approvals,
    ).toHaveLength(0);
    expect(
      (
        await owner.browser.call(routes.listApprovals, {
          params: { workspaceId: ws },
          path: '/api/test?filter=all',
        })
      ).body.data.approvals,
    ).toHaveLength(1);

    const applied = await owner.browser.call(routes.setApplicationStage, {
      params: a,
      body: { stage: 'applied' },
    });
    expect(applied.body.data.application).toMatchObject({ stage: 'applied', appliedVia: 'manual' });
    const notes = await owner.browser.call(routes.updateApplication, {
      method: 'PATCH',
      params: a,
      body: { notes: 'Recruiter: Tola' },
    });
    expect(notes.body.data.application.notes).toBe('Recruiter: Tola');

    const list = await owner.browser.call(routes.listApplications, {
      params: { workspaceId: ws },
      path: `/api/test?campaignId=${c.campaignId}`,
    });
    expect(list.body.data.applications).toHaveLength(1);
    expect(list.body.data.applications[0].documents).toEqual([
      expect.objectContaining({ kind: 'cover_letter', version: 1 }),
    ]);
  });

  it('Autopilot grants approvals without asking, and switching back to ask first restores prompts', async () => {
    const owner = await signUp('pilot');
    const ws = (await owner.browser.call(routes.createWorkspace, { body: { name: 'Pilot' } })).body
      .data.workspace.workspaceId as string;
    await owner.browser.call(routes.addFact, {
      params: { workspaceId: ws },
      body: { category: 'skill', value: { name: 'React' } },
    });
    const campaign = await owner.browser.call(routes.createCampaign, {
      params: { workspaceId: ws },
      body: { name: 'Auto', targetRole: 'Frontend Developer' },
    });
    const c = { workspaceId: ws, campaignId: campaign.body.data.campaign.id as string };
    await owner.browser.call(routes.setCampaignAutomation, {
      method: 'PUT',
      params: c,
      body: { mode: 'full' },
    });
    const mk = async () => {
      const created = await owner.browser.call(routes.createApplication, {
        params: c,
        body: { opportunityId: await insertOpportunity(ws, c.campaignId) },
      });
      const a = { workspaceId: ws, applicationId: created.body.data.application.id as string };
      await owner.browser.call(routes.saveApplicationDocument, {
        params: a,
        body: { kind: 'cover_letter', text: 'My own letter.' },
      });
      return a;
    };
    const a1 = await mk();
    const auto = await owner.browser.call(routes.requestApplicationApproval, {
      params: a1,
      body: { actionType: 'submit_application' },
    });
    expect(auto.body.data.approval).toMatchObject({
      status: 'approved',
      authorizationKind: 'automation_full',
    });
    await owner.browser.call(routes.setCampaignAutomation, {
      method: 'PUT',
      params: c,
      body: { mode: 'approval_required' },
    });
    const a2 = await mk();
    const asked = await owner.browser.call(routes.requestApplicationApproval, {
      params: a2,
      body: { actionType: 'submit_application' },
    });
    expect(asked.body.data.approval).toMatchObject({
      status: 'pending',
      decisionReason: 'approval_mode',
    });
    const cancelled = await owner.browser.call(routes.cancelApproval, {
      params: { workspaceId: ws, approvalId: asked.body.data.approval.id },
      body: {},
    });
    expect(cancelled.body.data.approval.status).toBe('cancelled');
  });
});
