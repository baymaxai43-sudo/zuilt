/**
 * M5 API route tests: real handlers + real Postgres (RLS) + in-memory auth + TEST-ONLY
 * storage for CV uploads. Runs only with TEST_DATABASE_URL.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadServerEnv } from '@zuilt/config';
import { createTestDatabase, type TestDatabase } from '@zuilt/db/testing';
import { UnconfiguredPortfolioAdapter } from '@zuilt/identity';
import {
  buildTestPdf,
  TestOnlyMemoryStorage,
  TestOnlyStubAiProvider,
} from '@zuilt/identity/testing';
import { createLogger } from '@zuilt/logger';
import { FakeAuth } from '@/test/fake-auth';
import { TestBrowser } from '@/test/browser';
import { createRoutes, type Routes } from './routes';

const baseUrl = process.env.TEST_DATABASE_URL;

describe.skipIf(!baseUrl)('campaign routes (TEST_DATABASE_URL)', () => {
  let db: TestDatabase;
  let auth: FakeAuth;
  let routes: Routes;
  let storage: TestOnlyMemoryStorage;
  let seq = 0;

  async function signUp(label: string) {
    const browser = new TestBrowser();
    const email = `${label}-${++seq}@m5.test`;
    expect(
      (await browser.call(routes.register, { body: { email, password: 'correct horse battery' } }))
        .status,
    ).toBe(201);
    await auth.confirm(email);
    return { browser, email };
  }

  async function team() {
    const owner = await signUp('owner');
    const member = await signUp('member');
    const outsider = await signUp('outsider');
    const ws = (await owner.browser.call(routes.createWorkspace, { body: { name: 'Ada' } })).body
      .data.workspace.workspaceId as string;
    const inv = await owner.browser.call(routes.createInvitation, {
      params: { workspaceId: ws },
      body: { email: member.email, role: 'member' },
    });
    const token = new URL(inv.body.data.inviteUrl).pathname.split('/').pop()!;
    expect((await member.browser.call(routes.acceptInvitation, { body: { token } })).status).toBe(
      200,
    );
    await outsider.browser.call(routes.createWorkspace, { body: { name: 'Other' } });
    return { ws, owner, member, outsider };
  }

  async function uploadCv(browser: TestBrowser, ws: string, title: string) {
    const bytes = buildTestPdf(['Ada Lovelace']);
    const started = await browser.call(routes.startCvUpload, {
      params: { workspaceId: ws },
      body: { fileName: 'cv.pdf', mimeType: 'application/pdf', sizeBytes: bytes.length, title },
    });
    const { cvId, versionId, upload } = started.body.data;
    storage.put(upload.path, bytes);
    await browser.call(routes.completeCvUpload, {
      params: { workspaceId: ws, cvId, versionId },
      body: {},
    });
    return cvId as string;
  }

  beforeAll(async () => {
    db = await createTestDatabase(baseUrl!, 'm5routes');
    auth = new FakeAuth(() => db.sql);
    storage = new TestOnlyMemoryStorage();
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

  it('rejects unauthenticated access to every M5 route', async () => {
    const anon = new TestBrowser();
    const w = { workspaceId: crypto.randomUUID() };
    const c = { ...w, campaignId: crypto.randomUUID() };
    const id = crypto.randomUUID();
    const calls = [
      anon.call(routes.listCampaigns, { params: w }),
      anon.call(routes.createCampaign, { params: w, body: {} }),
      anon.call(routes.getCampaign, { params: c }),
      anon.call(routes.updateCampaign, { method: 'PATCH', params: c, body: {} }),
      anon.call(routes.deleteCampaign, { method: 'DELETE', params: c, body: {} }),
      anon.call(routes.setCampaignStatus, { params: c, body: {} }),
      anon.call(routes.setCampaignAutomation, { method: 'PUT', params: c, body: {} }),
      anon.call(routes.setCampaignCvs, { method: 'PUT', params: c, body: {} }),
      anon.call(routes.addCampaignContext, { params: c, body: {} }),
      anon.call(routes.updateCampaignContext, {
        method: 'PATCH',
        params: { ...c, entryId: id },
        body: {},
      }),
      anon.call(routes.deleteCampaignContext, { method: 'DELETE', params: { ...c, entryId: id } }),
      anon.call(routes.addCampaignFact, { params: c, body: {} }),
      anon.call(routes.editCampaignFact, {
        method: 'PATCH',
        params: { ...c, factId: id },
        body: {},
      }),
      anon.call(routes.deleteCampaignFact, { method: 'DELETE', params: { ...c, factId: id } }),
      anon.call(routes.promoteCampaignFact, { params: { ...c, factId: id }, body: {} }),
    ];
    for (const res of await Promise.all(calls)) {
      expect(res.status).toBe(401);
    }
  });

  it('full campaign flow through the API', async () => {
    const { ws, owner, member } = await team();
    const w = { workspaceId: ws };
    const created = await member.browser.call(routes.createCampaign, {
      params: w,
      body: {
        name: 'Frontend — Remote — UK',
        targetRole: 'Frontend Developer',
        targetLocation: 'United Kingdom',
        workArrangements: ['remote'],
        salary: { min: 60000, currency: 'gbp', period: 'year' },
      },
    });
    expect(created.status).toBe(201);
    const campaign = created.body.data.campaign;
    expect(campaign).toMatchObject({
      status: 'active',
      salary: { min: 60000, max: null, currency: 'GBP', period: 'year' },
      automation: { mode: 'approval_required' },
      progress: { opportunitiesDiscovered: null, applicationsPrepared: null },
    });
    const c = { ...w, campaignId: campaign.id as string };

    const list = await owner.browser.call(routes.listCampaigns, { params: w });
    expect(list.body.data.campaigns.map((x: { id: string }) => x.id)).toEqual([campaign.id]);
    expect(list.body.data.permissions).toEqual({ canEnableAutomation: true });

    const patched = await member.browser.call(routes.updateCampaign, {
      method: 'PATCH',
      params: c,
      body: { requiredSkills: ['React'], targetLocation: '' },
    });
    expect(patched.body.data.campaign).toMatchObject({
      requiredSkills: ['React'],
      targetLocation: null,
    });

    const cvId = await uploadCv(member.browser, ws, 'Frontend CV');
    const cvs = await member.browser.call(routes.setCampaignCvs, {
      method: 'PUT',
      params: c,
      body: { cvIds: [cvId], primaryCvId: cvId },
    });
    expect(cvs.status).toBe(200);
    expect(cvs.body.data.campaign.primaryCv).toMatchObject({ cvId, title: 'Frontend CV' });

    const entry = await member.browser.call(routes.addCampaignContext, {
      params: c,
      body: { kind: 'preference', body: 'Product companies only' },
    });
    expect(entry.status).toBe(201);
    const entryId = entry.body.data.entry.id as string;
    expect(
      (
        await member.browser.call(routes.updateCampaignContext, {
          method: 'PATCH',
          params: { ...c, entryId },
          body: { body: 'Product companies first' },
        })
      ).body.data.entry.body,
    ).toBe('Product companies first');

    const fact = await member.browser.call(routes.addCampaignFact, {
      params: c,
      body: { category: 'skill', value: { name: 'Storybook' } },
    });
    expect(fact.status).toBe(201);
    const factId = fact.body.data.fact.id as string;
    const profileBefore = await member.browser.call(routes.getProfile, { params: w });
    expect(profileBefore.body.data.profile.facts).toEqual([]);

    const detail = await member.browser.call(routes.getCampaign, { params: c });
    expect(detail.body.data.context).toHaveLength(1);
    expect(detail.body.data.facts.map((f: { id: string }) => f.id)).toEqual([factId]);
    expect(detail.body.data.available).toEqual({ identityFacts: [], portfolioProjects: [] });

    const promoted = await member.browser.call(routes.promoteCampaignFact, {
      params: { ...c, factId },
      body: {},
    });
    expect(promoted.status).toBe(200);
    const profileAfter = await member.browser.call(routes.getProfile, { params: w });
    expect(profileAfter.body.data.profile.facts.map((f: { label: string }) => f.label)).toEqual([
      'Storybook',
    ]);
    expect(
      (
        await member.browser.call(routes.promoteCampaignFact, {
          params: { ...c, factId },
          body: {},
        })
      ).status,
    ).toBe(409);

    // Lifecycle and delete.
    const del = () =>
      member.browser.call(routes.deleteCampaign, {
        method: 'DELETE',
        params: c,
        body: { confirmName: 'Frontend — Remote — UK' },
      });
    expect((await del()).body.error!.details.reason).toBe('campaign_active');
    const paused = await member.browser.call(routes.setCampaignStatus, {
      params: c,
      body: { action: 'pause' },
    });
    expect(paused.body.data.campaign.status).toBe('paused');
    const bad = await member.browser.call(routes.setCampaignStatus, {
      params: c,
      body: { action: 'resume-now' },
    });
    expect(bad.status).toBe(400);
    expect((await del()).status).toBe(200);
    expect((await member.browser.call(routes.getCampaign, { params: c })).status).toBe(404);
  });

  it('automation: members cannot enable it; owners can; the choice is returned', async () => {
    const { ws, owner, member } = await team();
    const w = { workspaceId: ws };
    const denied = await member.browser.call(routes.createCampaign, {
      params: w,
      body: { name: 'Auto', targetRole: 'Dev', automation: { mode: 'full' } },
    });
    expect(denied.status).toBe(403);
    expect(denied.body.error!.details.reason).toBe('automation_forbidden');
    const listed = await member.browser.call(routes.listCampaigns, { params: w });
    expect(listed.body.data.campaigns).toEqual([]);
    expect(listed.body.data.permissions).toEqual({ canEnableAutomation: false });

    const created = await member.browser.call(routes.createCampaign, {
      params: w,
      body: { name: 'Auto', targetRole: 'Dev' },
    });
    const c = { ...w, campaignId: created.body.data.campaign.id as string };
    expect(
      (
        await member.browser.call(routes.setCampaignAutomation, {
          method: 'PUT',
          params: c,
          body: { mode: 'limited', dailyCap: 2, allowedActions: ['send_email'] },
        })
      ).status,
    ).toBe(403);
    const incomplete = await owner.browser.call(routes.setCampaignAutomation, {
      method: 'PUT',
      params: c,
      body: { mode: 'limited' },
    });
    expect(incomplete.status).toBe(400);
    const set = await owner.browser.call(routes.setCampaignAutomation, {
      method: 'PUT',
      params: c,
      body: {
        mode: 'limited',
        dailyCap: 2,
        allowedActions: ['submit_application'],
        allowedDestinations: ['greenhouse.io'],
      },
    });
    expect(set.status).toBe(200);
    expect(set.body.data.campaign.automation).toMatchObject({
      mode: 'limited',
      dailyCap: 2,
      allowedActions: ['submit_application'],
      allowedDestinations: ['greenhouse.io'],
    });
    const lowered = await member.browser.call(routes.setCampaignAutomation, {
      method: 'PUT',
      params: c,
      body: { mode: 'approval_required' },
    });
    expect(lowered.body.data.campaign.automation.mode).toBe('approval_required');
  });

  it('isolation, CSRF, strict bodies, malformed ids and filters', async () => {
    const { ws, member, outsider } = await team();
    const w = { workspaceId: ws };
    const created = await member.browser.call(routes.createCampaign, {
      params: w,
      body: { name: 'Mine', targetRole: 'Dev' },
    });
    const c = { ...w, campaignId: created.body.data.campaign.id as string };
    // Outsider: 404 on the workspace and on the campaign through their own workspace.
    expect((await outsider.browser.call(routes.getCampaign, { params: c })).status).toBe(404);
    expect((await outsider.browser.call(routes.listCampaigns, { params: w })).status).toBe(404);
    // Malformed ids are 404s.
    expect(
      (await member.browser.call(routes.getCampaign, { params: { ...w, campaignId: 'nope' } }))
        .status,
    ).toBe(404);
    // Cross-site write refused.
    const csrf = await member.browser.call(routes.createCampaign, {
      params: w,
      body: { name: 'X', targetRole: 'Y' },
      headers: { origin: 'https://evil.example' },
    });
    expect(csrf.status).toBe(403);
    // Unknown field and bad filter.
    expect(
      (
        await member.browser.call(routes.createCampaign, {
          params: w,
          body: { name: 'X', targetRole: 'Y', status: 'archived' },
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await member.browser.call(routes.listCampaigns, {
          params: w,
          path: '/api/test?filter=everything',
        })
      ).status,
    ).toBe(400);
    const archived = await member.browser.call(routes.listCampaigns, {
      params: w,
      path: '/api/test?filter=archived',
    });
    expect(archived.body.data.campaigns).toEqual([]);
    // Duplicate name → 409.
    const dup = await member.browser.call(routes.createCampaign, {
      params: w,
      body: { name: 'mine', targetRole: 'Dev' },
    });
    expect(dup.status).toBe(409);
  });
});
