/**
 * M4 API route tests: real handlers + real Postgres (RLS) + in-memory auth + TEST-ONLY
 * storage / AI / portfolio adapters. Runs only with TEST_DATABASE_URL.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AiProvider } from '@zuilt/ai';
import { loadServerEnv } from '@zuilt/config';
import { createTestDatabase, type TestDatabase } from '@zuilt/db/testing';
import { UnconfiguredPortfolioAdapter, type CvStorage } from '@zuilt/identity';
import {
  buildTestPdf,
  TestOnlyMemoryStorage,
  TestOnlyStubAiProvider,
} from '@zuilt/identity/testing';
import { createLogger } from '@zuilt/logger';
import { FakeAuth } from '../test/fake-auth';
import { ORIGIN, TestBrowser } from '../test/browser';
import { createRoutes, type Routes } from './routes';

const baseUrl = process.env.TEST_DATABASE_URL;

const CV_LINES = ['Ada Lovelace', 'Senior Backend Engineer', 'Skills: TypeScript, PostgreSQL'];
const model = () => ({
  name: { fullName: 'Ada Lovelace', evidence: 'Ada Lovelace', confidence: 0.95 },
  skills: [{ name: 'TypeScript', evidence: 'TypeScript', confidence: 0.9 }],
  contacts: [],
  links: [],
  experience: [],
  education: [],
  certifications: [],
  projects: [],
  achievements: [],
  languages: [],
});

describe.skipIf(!baseUrl)('identity & CV library routes (TEST_DATABASE_URL)', () => {
  let db: TestDatabase;
  let auth: FakeAuth;
  let routes: Routes;
  let unconfiguredRoutes: Routes;
  let storage: TestOnlyMemoryStorage;
  let seq = 0;

  function build(ai: AiProvider, store: CvStorage | null) {
    const env = loadServerEnv({ APP_URL: 'http://localhost:3000', LOG_LEVEL: 'silent' });
    return createRoutes({
      logger: () => createLogger({ level: 'silent' }),
      env: () => env,
      sql: () => db.sql,
      auth: (request) => auth.gateway(request),
      allowedOrigins: () => [ORIGIN],
      identity: () => ({
        ai,
        portfolio: { adapter: new UnconfiguredPortfolioAdapter() },
        storage: (token) => (token ? store : null),
      }),
    });
  }

  async function signUp(label: string) {
    const email = `${label}-${++seq}@m4.test`;
    const browser = await auth.client(email);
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

  async function upload(browser: TestBrowser, ws: string, r: Routes = routes) {
    const bytes = buildTestPdf(CV_LINES);
    const started = await browser.call(r.startCvUpload, {
      params: { workspaceId: ws },
      body: {
        fileName: 'ada.pdf',
        mimeType: 'application/pdf',
        sizeBytes: bytes.length,
        title: 'Backend CV',
      },
    });
    expect(started.status).toBe(201);
    const { cvId, versionId, upload: u } = started.body.data;
    storage.put(u.path, bytes);
    const done = await browser.call(r.completeCvUpload, {
      params: { workspaceId: ws, cvId, versionId },
      body: {},
    });
    expect(done.status).toBe(200);
    return { cvId: cvId as string, versionId: versionId as string, done };
  }

  beforeAll(async () => {
    db = await createTestDatabase(baseUrl!, 'm4routes');
    auth = new FakeAuth(() => db.sql);
    storage = new TestOnlyMemoryStorage();
    routes = build(new TestOnlyStubAiProvider(model), storage);
    unconfiguredRoutes = build(new TestOnlyStubAiProvider(model, false), storage);
  }, 60_000);

  afterAll(async () => {
    await db?.drop();
  });

  it('rejects unauthenticated access to every M4 route', async () => {
    const anon = new TestBrowser();
    const w = { workspaceId: crypto.randomUUID() };
    const id = crypto.randomUUID();
    const calls = [
      anon.call(routes.getProfile, { params: w }),
      anon.call(routes.addFact, { params: w, body: { category: 'skill', value: { name: 'Go' } } }),
      anon.call(routes.editFact, {
        method: 'PATCH',
        params: { ...w, factId: id },
        body: { value: {} },
      }),
      anon.call(routes.deleteFact, { method: 'DELETE', params: { ...w, factId: id } }),
      anon.call(routes.reviewFact, { params: { ...w, factId: id }, body: { decision: 'accept' } }),
      anon.call(routes.listCvs, { params: w }),
      anon.call(routes.startCvUpload, { params: w, body: {} }),
      anon.call(routes.getCv, { params: { ...w, cvId: id } }),
      anon.call(routes.updateCv, {
        method: 'PATCH',
        params: { ...w, cvId: id },
        body: { title: 'x' },
      }),
      anon.call(routes.deleteCv, { method: 'DELETE', params: { ...w, cvId: id } }),
      anon.call(routes.completeCvUpload, { params: { ...w, cvId: id, versionId: id }, body: {} }),
      anon.call(routes.extractCvVersion, { params: { ...w, cvId: id, versionId: id }, body: {} }),
      anon.call(routes.useCvVersion, { params: { ...w, cvId: id, versionId: id }, body: {} }),
      anon.call(routes.downloadCvVersion, { params: { ...w, cvId: id, versionId: id } }),
      anon.call(routes.listPortfolio, { params: w }),
      anon.call(routes.addPortfolioSource, { params: w, body: { url: 'ada.dev' } }),
      anon.call(routes.deletePortfolioSource, { method: 'DELETE', params: { ...w, sourceId: id } }),
      anon.call(routes.fetchPortfolioSource, { params: { ...w, sourceId: id }, body: {} }),
      anon.call(routes.setPortfolioReuse, {
        params: { ...w, sourceId: id },
        body: { authorized: true },
      }),
      anon.call(routes.reviewPortfolioProject, {
        params: { ...w, projectId: id },
        body: { decision: 'reject' },
      }),
    ];
    for (const res of await Promise.all(calls)) {
      expect(res.status).toBe(401);
    }
  });

  it('non-members get 404 (also for malformed ids); cross-site writes 403; strict bodies 400', async () => {
    const { ws, member, outsider } = await team();
    for (const res of [
      await outsider.browser.call(routes.getProfile, { params: { workspaceId: ws } }),
      await outsider.browser.call(routes.listCvs, { params: { workspaceId: ws } }),
      await outsider.browser.call(routes.addFact, {
        params: { workspaceId: ws },
        body: { category: 'skill', value: { name: 'Go' } },
      }),
      await member.browser.call(routes.getCv, { params: { workspaceId: ws, cvId: 'not-a-uuid' } }),
    ]) {
      expect(res.status).toBe(404);
    }
    const csrf = await member.browser.call(routes.addFact, {
      params: { workspaceId: ws },
      body: { category: 'skill', value: { name: 'Go' } },
      headers: { origin: 'https://evil.example' },
    });
    expect(csrf.status).toBe(403);
    const extra = await member.browser.call(routes.addFact, {
      params: { workspaceId: ws },
      body: { category: 'skill', value: { name: 'Go' }, verificationStatus: 'user_verified' },
    });
    expect(extra.status).toBe(400);
    const badValue = await member.browser.call(routes.addFact, {
      params: { workspaceId: ws },
      body: { category: 'experience', value: { title: 'Engineer' } },
    });
    expect(badValue.status).toBe(400);
    expect(badValue.body.error!.details[0].path).toBe('value.organization');
    const badType = await member.browser.call(routes.startCvUpload, {
      params: { workspaceId: ws },
      body: { fileName: 'cv.exe', mimeType: 'application/pdf', sizeBytes: 10, title: 'x' },
    });
    expect(badType.status).toBe(400);
    const tooBig = await member.browser.call(routes.startCvUpload, {
      params: { workspaceId: ws },
      body: {
        fileName: 'cv.pdf',
        mimeType: 'application/pdf',
        sizeBytes: 11 * 1024 * 1024,
        title: 'x',
      },
    });
    expect(tooBig.status).toBe(400);
  });

  it('upload → complete → extract (not configured → 503; configured → suggestions) → review', async () => {
    const { ws, member, outsider } = await team();
    const { cvId, versionId, done } = await upload(member.browser, ws);
    expect(done.body.data).toMatchObject({
      textExtracted: true,
      capabilities: { cvStorage: true, cvExtraction: true, portfolioFetch: false },
      cv: {
        title: 'Backend CV',
        currentVersion: { versionNumber: 1, extractionStatus: 'text_extracted' },
      },
    });
    const notConfigured = await member.browser.call(unconfiguredRoutes.extractCvVersion, {
      params: { workspaceId: ws, cvId, versionId },
      body: {},
    });
    expect(notConfigured.status).toBe(503);
    expect(notConfigured.body.error).toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      details: { reason: 'extraction_not_configured' },
    });
    expect(notConfigured.body.error!.message).toMatch(/not configured/);

    const extracted = await member.browser.call(routes.extractCvVersion, {
      params: { workspaceId: ws, cvId, versionId },
      body: {},
    });
    expect(extracted.status).toBe(200);
    expect(extracted.body.data.factCount).toBe(2);

    const profile = await member.browser.call(routes.getProfile, { params: { workspaceId: ws } });
    expect(profile.body.data.profile.facts).toEqual([]);
    const pending = profile.body.data.profile.pending as {
      id: string;
      category: string;
      verificationStatus: string;
    }[];
    expect(pending.map((f) => f.verificationStatus)).toEqual([
      'ai_extracted_unverified',
      'ai_extracted_unverified',
    ]);
    expect(profile.body.data.permissions).toEqual({ canAuthorizeReuse: false });

    const name = pending.find((f) => f.category === 'name')!;
    const accepted = await member.browser.call(routes.reviewFact, {
      params: { workspaceId: ws, factId: name.id },
      body: { decision: 'accept' },
    });
    expect(accepted.body.data.fact.verificationStatus).toBe('user_verified');
    // Outsider cannot touch the fact through their own workspace either.
    const outsiderWs = (await outsider.browser.call(routes.listWorkspaces)).body.data.workspaces[0]
      .workspaceId;
    const cross = await outsider.browser.call(routes.reviewFact, {
      params: { workspaceId: outsiderWs, factId: name.id },
      body: { decision: 'reject' },
    });
    expect(cross.status).toBe(404);

    const dl = await member.browser.call(routes.downloadCvVersion, {
      params: { workspaceId: ws, cvId, versionId },
    });
    expect(dl.body.data).toMatchObject({ expiresInSeconds: 60 });

    // One-flow chat: "use" puts the rest straight into the profile (no review step).
    const used = await member.browser.call(routes.useCvVersion, {
      params: { workspaceId: ws, cvId, versionId },
      body: {},
    });
    expect(used.status).toBe(200);
    expect(used.body.data).toMatchObject({ extraction: 'already_done', accepted: 1 });
    const after = await member.browser.call(routes.getProfile, { params: { workspaceId: ws } });
    expect(after.body.data.profile.pending).toEqual([]);
    expect(
      (
        await outsider.browser.call(routes.useCvVersion, {
          params: { workspaceId: ws, cvId, versionId },
          body: {},
        })
      ).status,
    ).toBe(404);

    // Onboarding can now record that a CV was uploaded.
    const onboarding = await member.browser.call(routes.onboardingCv, {
      body: { action: 'uploaded' },
    });
    expect(onboarding.status).toBe(200);
  });

  it('roles: members cannot delete others’ CVs or authorise portfolio reuse (403)', async () => {
    const { ws, owner, member } = await team();
    const { cvId } = await upload(owner.browser, ws);
    const del = await member.browser.call(routes.deleteCv, {
      method: 'DELETE',
      params: { workspaceId: ws, cvId },
    });
    expect(del.status).toBe(403);
    const renamed = await member.browser.call(routes.updateCv, {
      method: 'PATCH',
      params: { workspaceId: ws, cvId },
      body: { title: 'Renamed', targetRoles: ['Backend engineer'] },
    });
    expect(renamed.body.data.cv).toMatchObject({
      title: 'Renamed',
      targetRoles: ['Backend engineer'],
    });

    const src = await member.browser.call(routes.addPortfolioSource, {
      params: { workspaceId: ws },
      body: { url: 'https://ada.dev' },
    });
    expect(src.status).toBe(201);
    const sourceId = src.body.data.source.id;
    const reuse = await member.browser.call(routes.setPortfolioReuse, {
      params: { workspaceId: ws, sourceId },
      body: { authorized: true },
    });
    expect(reuse.status).toBe(403);
    const ownerReuse = await owner.browser.call(routes.setPortfolioReuse, {
      params: { workspaceId: ws, sourceId },
      body: { authorized: true },
    });
    expect(ownerReuse.status).toBe(200);

    const fetched = await member.browser.call(routes.fetchPortfolioSource, {
      params: { workspaceId: ws, sourceId },
      body: {},
    });
    expect(fetched.status).toBe(503);
    expect(fetched.body.error!.details.reason).toBe('portfolio_fetch_not_configured');

    const ssrf = await member.browser.call(routes.addPortfolioSource, {
      params: { workspaceId: ws },
      body: { url: 'http://localhost:6379/' },
    });
    expect(ssrf.status).toBe(400);
    expect(ssrf.body.error!.details.reason).toBe('invalid_portfolio_url');

    const ownerDel = await owner.browser.call(routes.deleteCv, {
      method: 'DELETE',
      params: { workspaceId: ws, cvId },
    });
    expect(ownerDel.body.data).toEqual({ deleted: true, filesRemoved: true });
  });

  it('reports storage not configured honestly', async () => {
    const { ws, member } = await team();
    const noStorage = build(new TestOnlyStubAiProvider(model), null);
    const res = await member.browser.call(noStorage.startCvUpload, {
      params: { workspaceId: ws },
      body: { fileName: 'cv.pdf', mimeType: 'application/pdf', sizeBytes: 100, title: 'x' },
    });
    expect(res.status).toBe(503);
    expect(res.body.error!.details.reason).toBe('storage_not_configured');
    const list = await member.browser.call(noStorage.listCvs, { params: { workspaceId: ws } });
    expect(list.body.data.capabilities.cvStorage).toBe(false);
  });
});
