/**
 * M4 database integration tests against a real Postgres (TEST_DATABASE_URL, a
 * THROWAWAY server; each run creates and drops its own database). Covers workspace
 * isolation under RLS, grants, CV versioning, the upload/extraction state machines,
 * "failed extraction never corrupts existing records", storage bucket policies and
 * portfolio suggestions/reuse consent.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withUserContext, type Sql } from '@zuilt/db';
import { createTestDatabase, insertAuthUser, type TestDatabase } from '@zuilt/db/testing';
import { createWorkspace, createInvitation, acceptInvitation } from '@zuilt/workspaces';
import { UnconfiguredPortfolioAdapter } from './portfolio/fetcher';
import {
  addPortfolioSource,
  completeCvUpload,
  cvDownloadUrl,
  deleteCv,
  extractCvVersion,
  useCvVersion,
  fetchAndExtractPortfolio,
  startCvUpload,
  type IdentityDeps,
} from './pipeline';
import {
  addFact,
  deleteFact,
  editFact,
  getCv,
  getProfile,
  listCvs,
  listPortfolio,
  listReusablePortfolioProjects,
  reviewFact,
  reviewPortfolioProject,
  setPortfolioReuse,
  updateCv,
} from './service';
import { addFactInput } from './schemas';
import {
  buildTestDocx,
  buildTestPdf,
  TestOnlyMemoryStorage,
  TestOnlyPortfolioAdapter,
  TestOnlyStubAiProvider,
} from './testing';
import { DOCX_MIME, PDF_MIME } from './files';

const baseUrl = process.env.TEST_DATABASE_URL;

type Actor = { userId: string; email: string };

const CV_LINES = [
  'Ada Lovelace',
  'Senior Backend Engineer',
  'Lead Engineer - Analytical Engines Ltd (2019 - Present)',
  'Skills: TypeScript, PostgreSQL',
];

const goodModel = () => ({
  name: { fullName: 'Ada Lovelace', evidence: 'Ada Lovelace', confidence: 0.97 },
  headline: {
    text: 'Senior Backend Engineer',
    evidence: 'Senior Backend Engineer',
    confidence: 0.9,
  },
  skills: [
    { name: 'TypeScript', evidence: 'Skills: TypeScript', confidence: 0.95 },
    { name: 'PostgreSQL', evidence: 'PostgreSQL', confidence: 0.95 },
    { name: 'Haskell', evidence: 'Haskell', confidence: 0.9 }, // not in the CV → dropped
  ],
  experience: [
    {
      title: 'Lead Engineer',
      organization: 'Analytical Engines Ltd',
      startDate: '2019',
      endDate: 'Present',
      current: true,
      evidence: 'Lead Engineer - Analytical Engines Ltd (2019 - Present)',
      confidence: 0.9,
    },
  ],
  contacts: [],
  links: [],
  education: [],
  certifications: [],
  projects: [],
  achievements: [],
  languages: [],
});

describe.skipIf(!baseUrl)('professional identity & CV library (TEST_DATABASE_URL)', () => {
  let db: TestDatabase;
  let sql: Sql;
  let owner: Actor;
  let admin: Actor;
  let member: Actor;
  let outsider: Actor;
  let ws: string;
  let other: string;
  let storage: TestOnlyMemoryStorage;

  const actor = (u: { id: string; email: string }): Actor => ({ userId: u.id, email: u.email });
  const deps = (a: Actor, over: Partial<IdentityDeps> = {}): IdentityDeps => ({
    sql,
    actor: a,
    storage,
    ai: new TestOnlyStubAiProvider(goodModel),
    portfolio: { adapter: new UnconfiguredPortfolioAdapter() },
    ...over,
  });

  async function uploadCv(
    a: Actor,
    workspaceId: string,
    bytes: Uint8Array,
    opts: { cvId?: string; mime?: string } = {},
  ) {
    const mime = (opts.mime ?? PDF_MIME) as typeof PDF_MIME;
    const started = await startCvUpload(deps(a), workspaceId, {
      fileName: mime === PDF_MIME ? 'cv.pdf' : 'cv.docx',
      mimeType: mime,
      sizeBytes: bytes.length,
      ...(opts.cvId ? { cvId: opts.cvId } : { title: 'Backend CV' }),
    });
    storage.put(started.upload.path, bytes);
    const done = await completeCvUpload(deps(a), workspaceId, started.cvId, started.versionId);
    return { ...started, done };
  }

  /** A new workspace (owner + admin + member) so a test starts from an empty identity. */
  async function freshWorkspace(name: string) {
    const id = (await createWorkspace(sql, owner, { name })).workspaceId;
    for (const [who, role] of [
      [admin, 'admin'],
      [member, 'member'],
    ] as const) {
      const inv = await createInvitation(sql, owner, id, { email: who.email, role });
      await acceptInvitation(sql, who, { token: inv.token });
    }
    return id;
  }

  beforeAll(async () => {
    db = await createTestDatabase(baseUrl!, 'identity');
    sql = db.sql;
    storage = new TestOnlyMemoryStorage();
    owner = actor(await insertAuthUser(sql, { email: 'owner@id.test' }));
    admin = actor(await insertAuthUser(sql, { email: 'admin@id.test' }));
    member = actor(await insertAuthUser(sql, { email: 'member@id.test' }));
    outsider = actor(await insertAuthUser(sql, { email: 'outsider@id.test' }));
    ws = (await createWorkspace(sql, owner, { name: 'Ada' })).workspaceId;
    other = (await createWorkspace(sql, outsider, { name: 'Other' })).workspaceId;
    for (const [who, role] of [
      [admin, 'admin'],
      [member, 'member'],
    ] as const) {
      const inv = await createInvitation(sql, owner, ws, { email: who.email, role });
      await acceptInvitation(sql, who, { token: inv.token });
    }
  }, 60_000);

  afterAll(async () => {
    await db?.drop();
  });

  it('API roles cannot write the new tables directly; anon reads nothing', async () => {
    for (const table of [
      'professional_facts',
      'cvs',
      'cv_versions',
      'portfolio_sources',
      'portfolio_projects',
      'professional_identities',
    ]) {
      await expect(
        withUserContext(sql, owner, (tx) => tx.unsafe(`delete from public.${table}`)),
      ).rejects.toMatchObject({ code: '42501' });
    }
    await expect(
      withUserContext(
        sql,
        owner,
        (tx) => tx`update public.professional_facts set verification_status = 'user_verified'`,
      ),
    ).rejects.toMatchObject({ code: '42501' });
    const internal = [
      'ensure_professional_identity(gen_random_uuid())',
      'lock_cv_version(gen_random_uuid())',
    ];
    for (const fn of internal) {
      await expect(
        withUserContext(sql, owner, (tx) => tx.unsafe(`select private.${fn}`)),
      ).rejects.toMatchObject({
        code: '42501',
      });
    }
    const rls = await sql<{ relname: string; relrowsecurity: boolean }[]>`
      select relname, relrowsecurity from pg_class
      where relnamespace = 'public'::regnamespace and relkind = 'r'`;
    expect(rls.filter((r) => !r.relrowsecurity)).toEqual([]);
  });

  it('user-provided facts: add, edit, delete; validated; isolated per workspace', async () => {
    const input = addFactInput.parse({ category: 'skill', value: { name: ' Go ' } });
    const fact = await addFact(sql, member, ws, input);
    expect(fact).toMatchObject({
      category: 'skill',
      value: { name: 'Go' },
      source: 'user',
      verificationStatus: 'user_provided',
      confidence: null,
      scope: 'professional_identity',
    });
    const edited = await editFact(sql, member, ws, fact.id, { name: 'Golang' });
    expect(edited).toMatchObject({
      value: { name: 'Golang' },
      verificationStatus: 'user_provided',
    });
    await expect(editFact(sql, member, ws, fact.id, { name: '' })).rejects.toMatchObject({
      details: { reason: 'invalid_fact' },
    });
    // Outsider: not found everywhere.
    await expect(getProfile(sql, outsider, ws)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(editFact(sql, outsider, other, fact.id, { name: 'x' })).rejects.toMatchObject({
      details: { reason: 'fact_not_found' },
    });
    await expect(
      withUserContext(
        sql,
        outsider,
        (tx) => tx`select private.update_professional_fact(${fact.id}, '{"name":"x"}'::jsonb)`,
      ),
    ).rejects.toMatchObject({ message: 'fact_not_found' });
    const seen = await withUserContext(
      sql,
      outsider,
      (tx) => tx`select count(*)::int as n from public.professional_facts`,
    );
    expect(seen[0]!.n).toBe(0);
    await deleteFact(sql, member, ws, fact.id);
    expect((await getProfile(sql, member, ws)).facts.find((f) => f.id === fact.id)).toBeUndefined();
  });

  it('uploads a CV, verifies the stored file, extracts text and keeps versions', async () => {
    const first = await uploadCv(member, ws, buildTestPdf(CV_LINES));
    expect(first.versionNumber).toBe(1);
    expect(first.upload.path).toBe(`${ws}/${first.cvId}/${first.versionId}.pdf`);
    expect(first.done.textExtracted).toBe(true);
    expect(first.done.cv.currentVersion).toMatchObject({
      versionNumber: 1,
      uploadStatus: 'uploaded',
      extractionStatus: 'text_extracted',
      mimeType: PDF_MIME,
    });

    const second = await uploadCv(owner, ws, buildTestDocx(CV_LINES), {
      cvId: first.cvId,
      mime: DOCX_MIME,
    });
    expect(second.versionNumber).toBe(2);
    const cv = await getCv(sql, member, ws, first.cvId);
    expect(cv.versions.map((v) => [v.versionNumber, v.isCurrent, v.uploadStatus])).toEqual([
      [2, true, 'uploaded'],
      [1, false, 'uploaded'],
    ]);
    // Originals are kept.
    expect(storage.objects.has(first.upload.path)).toBe(true);
    expect(storage.objects.has(second.upload.path)).toBe(true);

    // Multiple CVs.
    await uploadCv(
      admin,
      ws,
      buildTestPdf(['Ada Lovelace', 'Data CV with enough letters to count as text']),
    );
    expect((await listCvs(sql, member, ws)).length).toBe(2);
    expect(await listCvs(sql, outsider, other)).toEqual([]);
    await expect(getCv(sql, outsider, other, first.cvId)).rejects.toMatchObject({
      details: { reason: 'cv_not_found' },
    });
    await expect(listCvs(sql, outsider, ws)).rejects.toMatchObject({ code: 'NOT_FOUND' });

    const link = await cvDownloadUrl(deps(member), ws, first.cvId, first.versionId);
    expect(link.url).toContain('download=cv.pdf');
  });

  it('rejects a file whose bytes do not match its type, and removes the object', async () => {
    const started = await startCvUpload(deps(member), ws, {
      fileName: 'cv.pdf',
      mimeType: PDF_MIME,
      sizeBytes: 20,
      title: 'Fake',
    });
    storage.put(started.upload.path, new TextEncoder().encode('<html>not a pdf</html>'));
    await expect(
      completeCvUpload(deps(member), ws, started.cvId, started.versionId),
    ).rejects.toMatchObject({
      details: { reason: 'invalid_file', detail: 'file_type_mismatch' },
    });
    expect(storage.objects.has(started.upload.path)).toBe(false);
    const cv = await getCv(sql, member, ws, started.cvId);
    expect(cv.versions[0]).toMatchObject({
      uploadStatus: 'rejected',
      uploadError: 'file_type_mismatch',
    });
    expect(cv.currentVersion).toBeNull();
    // A rejected/complete upload cannot be completed again.
    await expect(
      completeCvUpload(deps(member), ws, started.cvId, started.versionId),
    ).rejects.toMatchObject({
      details: { reason: 'upload_not_pending' },
    });
  });

  it('reports a missing upload without changing state; outsiders cannot complete', async () => {
    const started = await startCvUpload(deps(member), ws, {
      fileName: 'cv.pdf',
      mimeType: PDF_MIME,
      sizeBytes: 100,
      title: 'Pending',
    });
    await expect(
      completeCvUpload(deps(member), ws, started.cvId, started.versionId),
    ).rejects.toMatchObject({
      details: { reason: 'upload_missing' },
    });
    await expect(
      completeCvUpload(deps(outsider), other, started.cvId, started.versionId),
    ).rejects.toMatchObject({
      details: { reason: 'cv_version_not_found' },
    });
    await expect(
      completeCvUpload(deps(outsider), ws, started.cvId, started.versionId),
    ).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    expect((await getCv(sql, member, ws, started.cvId)).versions[0]!.uploadStatus).toBe(
      'pending_upload',
    );
  });

  it('extraction not configured: honest error, nothing claimed or changed', async () => {
    const { cvId, versionId } = await uploadCv(member, ws, buildTestPdf(CV_LINES));
    const before = await getProfile(sql, member, ws);
    const unconfigured = new TestOnlyStubAiProvider(goodModel, false);
    await expect(
      extractCvVersion(deps(member, { ai: unconfigured }), ws, cvId, versionId),
    ).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      details: { reason: 'extraction_not_configured' },
    });
    expect(unconfigured.requests).toHaveLength(0);
    expect((await getCv(sql, member, ws, cvId)).currentVersion!.extractionStatus).toBe(
      'text_extracted',
    );
    expect(await getProfile(sql, member, ws)).toEqual(before);
  });

  it('extracts grounded facts as unverified suggestions with traceable sources', async () => {
    const { cvId, versionId } = await uploadCv(member, ws, buildTestPdf(CV_LINES));
    const out = await extractCvVersion(deps(member), ws, cvId, versionId);
    expect(out.factCount).toBe(5); // Haskell dropped (not in the CV)
    expect(out.cv.currentVersion).toMatchObject({
      extractionStatus: 'succeeded',
      extractedFactCount: 5,
      extractionModel: 'gemini:test-only-stub',
    });
    const profile = await getProfile(sql, member, ws);
    const fromCv = profile.pending.filter((f) => f.sourceCvVersionId === versionId);
    expect(fromCv).toHaveLength(5);
    for (const f of fromCv) {
      expect(f).toMatchObject({
        source: 'cv',
        verificationStatus: 'ai_extracted_unverified',
        scope: 'professional_identity',
      });
      expect(f.confidence).toBeGreaterThan(0);
      expect(f.evidence).toBeTruthy();
      expect(f.sourceLabel).toContain('· v1 · cv.pdf');
    }
    expect(profile.facts.some((f) => f.sourceCvVersionId === versionId)).toBe(false); // never counted as verified
    expect(
      fromCv.find((f) => f.category === 'skill' && f.value.name === 'Haskell'),
    ).toBeUndefined();
  });

  it('review: accept → user_verified, edit keeps original, reject keeps it out; reviewed facts survive re-extraction', async () => {
    const ws = await freshWorkspace('Review');
    const { cvId, versionId } = await uploadCv(member, ws, buildTestPdf(CV_LINES));
    await extractCvVersion(deps(member), ws, cvId, versionId);
    const pending = (await getProfile(sql, member, ws)).pending.filter(
      (f) => f.sourceCvVersionId === versionId,
    );
    const name = pending.find((f) => f.category === 'name')!;
    const headline = pending.find((f) => f.category === 'headline')!;
    const ts = pending.find((f) => f.category === 'skill' && f.value.name === 'TypeScript')!;

    expect(await reviewFact(sql, member, ws, name.id, 'accept')).toMatchObject({
      verificationStatus: 'user_verified',
      confidence: 0.97,
    });
    const corrected = await editFact(sql, member, ws, headline.id, {
      text: 'Staff Backend Engineer',
    });
    expect(corrected).toMatchObject({
      verificationStatus: 'user_verified',
      value: { text: 'Staff Backend Engineer' },
      originalValue: { text: 'Senior Backend Engineer' },
    });
    expect(await reviewFact(sql, member, ws, ts.id, 'reject')).toMatchObject({ rejected: true });
    await expect(reviewFact(sql, member, ws, ts.id, 'accept')).rejects.toMatchObject({
      details: { reason: 'fact_already_reviewed' },
    });
    await expect(reviewFact(sql, member, ws, name.id, 'reject')).rejects.toMatchObject({
      details: { reason: 'fact_already_reviewed' },
    });

    // Re-extract the same version: unreviewed suggestions are replaced, reviewed ones untouched,
    // rejected and already-known values are not re-suggested.
    await extractCvVersion(deps(member), ws, cvId, versionId);
    const after = await getProfile(sql, member, ws);
    expect(after.facts.find((f) => f.id === name.id)).toMatchObject({
      verificationStatus: 'user_verified',
    });
    expect(after.facts.find((f) => f.id === headline.id)).toMatchObject({
      value: { text: 'Staff Backend Engineer' },
    });
    const again = after.pending.filter((f) => f.sourceCvVersionId === versionId);
    expect(again.map((f) => f.category).sort()).toEqual(['experience', 'skill']);
    expect(again.find((f) => f.category === 'skill')!.value).toEqual({ name: 'PostgreSQL' });
  });

  it('use from chat: reads the CV and puts its details in the profile with no review step', async () => {
    const ws = await freshWorkspace('Use from chat');
    const { cvId, versionId } = await uploadCv(member, ws, buildTestPdf(CV_LINES));
    const used = await useCvVersion(deps(member), ws, cvId, versionId);
    expect(used).toMatchObject({ extraction: 'done', reason: null });
    expect(used.accepted).toBeGreaterThan(3);
    const profile = await getProfile(sql, member, ws);
    expect(profile.pending.filter((f) => f.sourceCvVersionId === versionId)).toEqual([]);
    const fromCv = profile.facts.filter((f) => f.sourceCvVersionId === versionId);
    expect(fromCv.length).toBe(used.accepted);
    expect(fromCv.every((f) => f.verificationStatus === 'user_verified')).toBe(true);
    // Audited like a manual accept.
    const [audit] = await sql<{ n: number }[]>`
      select count(*)::int as n from public.audit_logs
      where workspace_id = ${ws} and action = 'profile.fact_accepted'`;
    expect(audit!.n).toBe(used.accepted);
    // Using it again changes nothing.
    expect(await useCvVersion(deps(member), ws, cvId, versionId)).toMatchObject({
      extraction: 'already_done',
      accepted: 0,
    });
    // Outsiders cannot use it.
    await expect(useCvVersion(deps(outsider), ws, cvId, versionId)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
  });

  it('use from chat: honest when reading is off or fails; a rejected fact stays rejected', async () => {
    const ws = await freshWorkspace('Use honest');
    const off = await uploadCv(member, ws, buildTestPdf(CV_LINES));
    const unconfigured = new TestOnlyStubAiProvider(goodModel, false);
    expect(
      await useCvVersion(deps(member, { ai: unconfigured }), ws, off.cvId, off.versionId),
    ).toMatchObject({ extraction: 'not_configured', accepted: 0 });

    const bad = await uploadCv(member, ws, buildTestPdf(CV_LINES));
    const boom = new TestOnlyStubAiProvider(() => {
      throw new Error('model down');
    });
    const failed = await useCvVersion(deps(member, { ai: boom }), ws, bad.cvId, bad.versionId);
    expect(failed).toMatchObject({ extraction: 'failed', accepted: 0 });
    expect(failed.reason).toEqual(expect.any(String));

    const ok = await uploadCv(member, ws, buildTestPdf(CV_LINES));
    await extractCvVersion(deps(member), ws, ok.cvId, ok.versionId);
    const pending = (await getProfile(sql, member, ws)).pending.filter(
      (f) => f.sourceCvVersionId === ok.versionId,
    );
    await reviewFact(sql, member, ws, pending[0]!.id, 'reject');
    const used = await useCvVersion(deps(member), ws, ok.cvId, ok.versionId);
    expect(used.accepted).toBe(pending.length - 1);
    const after = await getProfile(sql, member, ws);
    expect(after.facts.find((f) => f.id === pending[0]!.id)?.verificationStatus).not.toBe(
      'user_verified',
    );
  });

  it('FAILED extraction does not corrupt existing records (model failure, bad output, DB failure)', async () => {
    const ws = await freshWorkspace('Failures');
    const { cvId, versionId } = await uploadCv(member, ws, buildTestPdf(CV_LINES));
    await extractCvVersion(deps(member), ws, cvId, versionId);
    const snapshot = async () => {
      const rows =
        await sql`select id, value, verification_status, rejected_at from public.professional_facts
                             where workspace_id = ${ws} order by id`;
      return JSON.stringify(rows);
    };
    const before = await snapshot();

    // 1) Provider error.
    const boom = new TestOnlyStubAiProvider(() => {
      throw new Error('network down');
    });
    await expect(
      extractCvVersion(deps(member, { ai: boom }), ws, cvId, versionId),
    ).rejects.toMatchObject({
      details: { reason: 'extraction_failed' },
    });
    expect((await getCv(sql, member, ws, cvId)).currentVersion).toMatchObject({
      extractionStatus: 'failed',
      extractionError: 'ai_error',
    });
    expect(await snapshot()).toBe(before);

    // 2) Malformed model output.
    const junk = new TestOnlyStubAiProvider(() => ({ skills: 'all of them' }));
    await expect(
      extractCvVersion(deps(member, { ai: junk }), ws, cvId, versionId),
    ).rejects.toMatchObject({
      details: { detail: 'model_output_invalid' },
    });
    expect(await snapshot()).toBe(before);

    // 3) The database fails mid-batch (fault injected with a test-only trigger on the
    //    5th insert): the whole transaction rolls back — the earlier suggestions that
    //    were deleted at its start are back, and nothing partial is stored.
    await sql.unsafe(`
      create function public.test_fail_fact() returns trigger language plpgsql as $$
      begin
        if new.value ->> 'name' = 'FAIL_ME' then raise exception 'injected failure'; end if;
        return new;
      end $$;
      create trigger test_fail_fact before insert on public.professional_facts
        for each row execute function public.test_fail_fact();`);
    try {
      const dbFail = new TestOnlyStubAiProvider(() => {
        const m = goodModel();
        m.skills.push({ name: 'FAIL_ME', evidence: 'FAIL_ME', confidence: 0.5 });
        return m;
      });
      await sql`update public.cv_versions set extracted_text = ${`${CV_LINES.join('\n')}\nFAIL_ME`} where id = ${versionId}`;
      await expect(
        extractCvVersion(deps(member, { ai: dbFail }), ws, cvId, versionId),
      ).rejects.toBeTruthy();
      expect((await getCv(sql, member, ws, cvId)).currentVersion).toMatchObject({
        extractionStatus: 'failed',
        extractionError: 'storage_error',
      });
      expect(await snapshot()).toBe(before);
    } finally {
      await sql.unsafe(
        'drop trigger test_fail_fact on public.professional_facts; drop function public.test_fail_fact();',
      );
    }

    // A later successful run recovers.
    await sql`update public.cv_versions set extracted_text = ${CV_LINES.join('\n')} where id = ${versionId}`;
    await extractCvVersion(deps(member), ws, cvId, versionId);
    expect((await getCv(sql, member, ws, cvId)).currentVersion!.extractionStatus).toBe('succeeded');
  });

  it('concurrent extraction of one version is refused while one is running', async () => {
    const { cvId, versionId } = await uploadCv(member, ws, buildTestPdf(CV_LINES));
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const slow = new TestOnlyStubAiProvider(async () => {
      await gate;
      return goodModel();
    });
    const first = extractCvVersion(deps(member, { ai: slow }), ws, cvId, versionId);
    await new Promise((r) => setTimeout(r, 100));
    await expect(extractCvVersion(deps(owner), ws, cvId, versionId)).rejects.toMatchObject({
      details: { reason: 'extraction_in_progress' },
    });
    release();
    await expect(first).resolves.toMatchObject({ factCount: expect.any(Number) });
  });

  it('rename / describe / roles; delete is owner, admin or creator only', async () => {
    const ws = await freshWorkspace('Delete');
    const { cvId } = await uploadCv(admin, ws, buildTestPdf(CV_LINES));
    const updated = await updateCv(sql, member, ws, cvId, {
      title: 'Platform CV',
      description: 'For infra roles',
      targetRoles: ['Platform engineer', 'SRE'],
    });
    expect(updated).toMatchObject({
      title: 'Platform CV',
      description: 'For infra roles',
      targetRoles: ['Platform engineer', 'SRE'],
      canDelete: false,
    });
    expect((await updateCv(sql, member, ws, cvId, { description: '' })).description).toBeNull();
    await expect(updateCv(sql, outsider, other, cvId, { title: 'x' })).rejects.toMatchObject({
      details: { reason: 'cv_not_found' },
    });

    await expect(deleteCv(deps(member), ws, cvId)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const own = await uploadCv(member, ws, buildTestPdf(CV_LINES));
    await extractCvVersion(deps(member), ws, own.cvId, own.versionId);
    const accepted = (await getProfile(sql, member, ws)).pending.find(
      (f) => f.sourceCvVersionId === own.versionId,
    )!;
    await reviewFact(sql, member, ws, accepted.id, 'accept');
    expect(await deleteCv(deps(member), ws, own.cvId)).toEqual({
      deleted: true,
      filesRemoved: true,
    });
    expect(storage.objects.has(own.upload.path)).toBe(false);
    // Accepted facts outlive the CV (source label kept, reference cleared); suggestions go.
    const profile = await getProfile(sql, member, ws);
    expect(profile.facts.find((f) => f.id === accepted.id)).toMatchObject({
      sourceCvVersionId: null,
      source: 'cv',
    });
    expect(profile.pending.some((f) => f.sourceLabel?.includes(own.versionId))).toBe(false);

    storage.failRemove = true;
    expect(await deleteCv(deps(admin), ws, cvId)).toEqual({ deleted: true, filesRemoved: false });
    storage.failRemove = false;

    const audit = await sql<{ action: string }[]>`select action from public.audit_logs`;
    const actions = new Set(audit.map((a) => a.action));
    for (const a of [
      'cv.upload_started',
      'cv.version_uploaded',
      'cv.version_rejected',
      'cv.extraction_succeeded',
      'cv.extraction_failed',
      'cv.updated',
      'cv.deleted',
      'profile.fact_added',
      'profile.fact_accepted',
      'profile.fact_rejected',
      'profile.fact_edited',
      'profile.fact_deleted',
    ]) {
      expect(actions.has(a), a).toBe(true);
    }
  });

  it('storage policies: upload only to own pending path; read by members; delete only unreferenced objects', async () => {
    const started = await startCvUpload(deps(member), ws, {
      fileName: 'cv.pdf',
      mimeType: PDF_MIME,
      sizeBytes: 10,
      title: 'S',
    });
    const path = started.upload.path;
    const insertAs = (a: Actor, name: string) =>
      withUserContext(
        sql,
        a,
        (tx) =>
          tx`insert into storage.objects (bucket_id, name, owner) values ('cv-files', ${name}, ${a.userId})`,
      );
    const countAs = async (a: Actor, name: string) =>
      (
        await withUserContext(
          sql,
          a,
          (tx) => tx`select count(*)::int as n from storage.objects where name = ${name}`,
        )
      )[0]!.n;

    await expect(insertAs(owner, path)).rejects.toMatchObject({ code: '42501' }); // not the uploader
    await expect(insertAs(outsider, path)).rejects.toMatchObject({ code: '42501' });
    await expect(insertAs(member, `${ws}/${started.cvId}/other.pdf`)).rejects.toMatchObject({
      code: '42501',
    });
    await expect(insertAs(outsider, `${other}/x/y.pdf`)).rejects.toMatchObject({ code: '42501' });
    await insertAs(member, path);
    expect(await countAs(owner, path)).toBe(1);
    expect(await countAs(outsider, path)).toBe(0);
    // Overwrite is impossible (no UPDATE policy) and a live object cannot be deleted.
    const upd = await withUserContext(
      sql,
      member,
      (tx) => tx`update storage.objects set owner = null where name = ${path} returning id`,
    );
    expect(upd).toHaveLength(0);
    const del = await withUserContext(
      sql,
      owner,
      (tx) => tx`delete from storage.objects where name = ${path} returning id`,
    );
    expect(del).toHaveLength(0);
    // Expired pending versions no longer accept uploads.
    await sql`update public.cv_versions set upload_expires_at = now() - interval '1 minute' where id = ${started.versionId}`;
    await sql`delete from storage.objects where name = ${path}`;
    await expect(insertAs(member, path)).rejects.toMatchObject({ code: '42501' });
    // Once no version references it, members may delete the object.
    await sql`insert into storage.objects (bucket_id, name) values ('cv-files', ${path})`;
    await withUserContext(sql, owner, (tx) => tx`select private.delete_cv(${started.cvId})`);
    const removed = await withUserContext(
      sql,
      member,
      (tx) => tx`delete from storage.objects where name = ${path} returning id`,
    );
    expect(removed).toHaveLength(1);
    const bucket =
      await sql`select public, file_size_limit from storage.buckets where id = 'cv-files'`;
    expect(bucket[0]).toMatchObject({ public: false, file_size_limit: '10485760' });
  });

  it('portfolio: URL validation, honest not-configured, suggestions need confirmation, reuse consent', async () => {
    await expect(
      addPortfolioSource(deps(member), ws, 'http://169.254.169.254/latest'),
    ).rejects.toMatchObject({
      details: { reason: 'invalid_portfolio_url', detail: 'ip_literal_not_allowed' },
    });
    const source = await addPortfolioSource(deps(member), ws, 'ada.dev');
    expect(source).toMatchObject({
      url: 'https://ada.dev/',
      status: 'added',
      reuseAuthorized: false,
    });
    await expect(addPortfolioSource(deps(member), ws, 'https://ada.dev/')).rejects.toMatchObject({
      details: { reason: 'portfolio_source_exists' },
    });
    await expect(fetchAndExtractPortfolio(deps(member), ws, source.id)).rejects.toMatchObject({
      details: { reason: 'portfolio_fetch_not_configured' },
    });
    expect((await listPortfolio(sql, member, ws))[0]!.status).toBe('added');

    const page =
      'Engine Simulator: a browser simulator of the Analytical Engine. Built with Rust. Skills: Rust, WebAssembly';
    const adapter = new TestOnlyPortfolioAdapter(() => ({
      finalUrl: 'https://ada.dev/',
      title: 'Ada',
      text: page,
    }));
    const ai = new TestOnlyStubAiProvider(() => ({
      projects: [
        {
          name: 'Engine Simulator',
          description: 'a browser simulator of the Analytical Engine.',
          technologies: ['Rust'],
          evidence: 'Engine Simulator',
          confidence: 0.9,
        },
      ],
      skills: [{ name: 'WebAssembly', evidence: 'WebAssembly', confidence: 0.8 }],
      achievements: [],
      links: [],
    }));
    const portfolio = {
      adapter,
      resolver: async () => [{ address: '93.184.216.34', family: 4 as const }],
      robotsFetch: { resolver: async () => [{ address: '10.0.0.1', family: 4 as const }] },
    };
    // robots.txt unreachable → fail closed, recorded, nothing extracted.
    await expect(
      fetchAndExtractPortfolio(deps(member, { ai, portfolio }), ws, source.id),
    ).rejects.toMatchObject({
      details: { reason: 'portfolio_fetch_failed', detail: 'address_not_allowed' },
    });
    expect((await listPortfolio(sql, member, ws))[0]).toMatchObject({
      status: 'failed',
      lastError: 'address_not_allowed',
    });

    // robots.txt served by a local server → allowed; the page is extracted into suggestions.
    const server = http.createServer((_req, res) => res.writeHead(404).end());
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as AddressInfo).port;
    try {
      const okPortfolio = {
        ...portfolio,
        robotsUrl: () => `http://robots.dev:${port}/robots.txt`,
        robotsFetch: {
          resolver: async () => [{ address: '127.0.0.1', family: 4 as const }],
          isAllowedAddress: (ip: string) => ip === '127.0.0.1',
          checkUrl: () => undefined,
        },
      };
      // Fetched but AI not configured: content stored, nothing extracted, honest flag.
      const fetchedOnly = await fetchAndExtractPortfolio(
        deps(member, { ai: new TestOnlyStubAiProvider(() => ({}), false), portfolio: okPortfolio }),
        ws,
        source.id,
      );
      expect(fetchedOnly).toMatchObject({
        extracted: false,
        suggestions: 0,
        source: { status: 'fetched', hasContent: true },
      });

      const out = await fetchAndExtractPortfolio(
        deps(member, { ai, portfolio: okPortfolio }),
        ws,
        source.id,
      );
      expect(out).toMatchObject({
        extracted: true,
        suggestions: 2,
        source: { status: 'extracted' },
      });
      // The model saw the page only inside the untrusted block.
      expect(ai.requests[0]!.messages[1]!.content).toMatch(/<<<UNTRUSTED_WEBPAGE_[0-9a-f]+>>>/);
    } finally {
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    }

    // Suggestions are not profile information until confirmed.
    let [listed] = await listPortfolio(sql, member, ws);
    expect(listed!.projects).toEqual([
      expect.objectContaining({ name: 'Engine Simulator', status: 'suggested' }),
    ]);
    const skill = (await getProfile(sql, member, ws)).pending.find(
      (f) => f.sourcePortfolioSourceId === source.id,
    )!;
    expect(skill).toMatchObject({
      source: 'portfolio',
      verificationStatus: 'ai_extracted_unverified',
      value: { name: 'WebAssembly' },
    });
    expect(await listReusablePortfolioProjects(sql, member, ws)).toEqual([]);

    await reviewPortfolioProject(sql, member, ws, listed!.projects[0]!.id, 'confirm', {
      role: 'Sole developer',
    });
    [listed] = await listPortfolio(sql, member, ws);
    expect(listed!.projects[0]).toMatchObject({ status: 'confirmed', role: 'Sole developer' });
    // Confirmed but reuse not authorised → still not reusable across campaigns.
    expect(await listReusablePortfolioProjects(sql, member, ws)).toEqual([]);
    await expect(setPortfolioReuse(sql, member, ws, source.id, true)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await setPortfolioReuse(sql, admin, ws, source.id, true);
    expect(await listReusablePortfolioProjects(sql, member, ws)).toHaveLength(1);
    await expect(setPortfolioReuse(sql, outsider, other, source.id, true)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    await expect(listPortfolio(sql, outsider, ws)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(await listPortfolio(sql, outsider, other)).toEqual([]);
  });
});
