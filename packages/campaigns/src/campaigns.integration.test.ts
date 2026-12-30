/**
 * M5 database integration tests against a real Postgres (TEST_DATABASE_URL, a
 * THROWAWAY server; each run creates and drops its own database). Covers grants and
 * RLS, campaign creation and persisted settings, lifecycle and execution-safety rules,
 * campaign-specific CV selection, campaign-scoped context and facts (no leakage, no
 * automatic promotion), reuse consent, and the automation permission.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withUserContext, type Sql } from '@zuilt/db';
import { createTestDatabase, insertAuthUser, type TestDatabase } from '@zuilt/db/testing';
import {
  addFactInput,
  completeCvUpload,
  editFact,
  extractCvVersion,
  getProfile,
  setPortfolioReuse,
  startCvUpload,
  UnconfiguredPortfolioAdapter,
  type IdentityDeps,
} from '@zuilt/identity';
import {
  buildTestPdf,
  TestOnlyMemoryStorage,
  TestOnlyStubAiProvider,
} from '@zuilt/identity/testing';
import { acceptInvitation, createInvitation, createWorkspace } from '@zuilt/workspaces';
import { campaignRequiresApproval } from './model';
import { automationInput, createCampaignInput, updateCampaignInput } from './schemas';
import {
  addCampaignContext,
  addCampaignFact,
  createCampaign,
  deleteCampaign,
  deleteCampaignContext,
  deleteCampaignFact,
  editCampaignFact,
  getCampaign,
  getCampaignContext,
  listCampaigns,
  promoteCampaignFact,
  setCampaignAutomation,
  setCampaignCvs,
  setCampaignStatus,
  updateCampaign,
  updateCampaignContext,
} from './service';

const baseUrl = process.env.TEST_DATABASE_URL;

type Actor = { userId: string; email: string };

const CV_LINES = ['Ada Lovelace', 'Skills: TypeScript, PostgreSQL'];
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

describe.skipIf(!baseUrl)('campaign management (TEST_DATABASE_URL)', () => {
  let db: TestDatabase;
  let sql: Sql;
  let owner: Actor;
  let admin: Actor;
  let member: Actor;
  let outsider: Actor;
  let ws: string;
  let other: string;
  let storage: TestOnlyMemoryStorage;
  let seq = 0;

  const actor = (u: { id: string; email: string }): Actor => ({ userId: u.id, email: u.email });
  const deps = (a: Actor): IdentityDeps => ({
    sql,
    actor: a,
    storage,
    ai: new TestOnlyStubAiProvider(model),
    portfolio: { adapter: new UnconfiguredPortfolioAdapter() },
  });

  async function uploadCv(a: Actor, workspaceId: string, title: string, cvId?: string) {
    const bytes = buildTestPdf(CV_LINES);
    const started = await startCvUpload(deps(a), workspaceId, {
      fileName: 'cv.pdf',
      mimeType: 'application/pdf',
      sizeBytes: bytes.length,
      ...(cvId ? { cvId } : { title }),
    });
    storage.put(started.upload.path, bytes);
    await completeCvUpload(deps(a), workspaceId, started.cvId, started.versionId);
    return started;
  }

  const create = (a: Actor, workspaceId: string, over: Record<string, unknown> = {}) =>
    createCampaign(
      sql,
      a,
      workspaceId,
      createCampaignInput.parse({
        name: `Campaign ${++seq}`,
        targetRole: 'Frontend Developer',
        ...over,
      }),
    );

  const audit = async (target: string) =>
    (
      await sql<{ action: string; metadata: Record<string, unknown>; actor_user_id: string }[]>`
        select action, metadata, actor_user_id from public.audit_logs
        where target_id = ${target} order by created_at, id`
    ).map((r) => ({ action: r.action, metadata: r.metadata, actor: r.actor_user_id }));

  beforeAll(async () => {
    db = await createTestDatabase(baseUrl!, 'campaigns');
    sql = db.sql;
    storage = new TestOnlyMemoryStorage();
    owner = actor(await insertAuthUser(sql, { email: 'owner@c.test' }));
    admin = actor(await insertAuthUser(sql, { email: 'admin@c.test' }));
    member = actor(await insertAuthUser(sql, { email: 'member@c.test' }));
    outsider = actor(await insertAuthUser(sql, { email: 'outsider@c.test' }));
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

  it('grants: no direct writes, internals not executable, RLS everywhere', async () => {
    for (const table of ['campaigns', 'campaign_cvs', 'campaign_context']) {
      await expect(
        withUserContext(sql, owner, (tx) => tx.unsafe(`delete from public.${table}`)),
      ).rejects.toMatchObject({ code: '42501' });
      await expect(
        withUserContext(sql, owner, (tx) =>
          tx.unsafe(`update public.${table} set workspace_id = workspace_id`),
        ),
      ).rejects.toMatchObject({ code: '42501' });
    }
    const rows = await sql<{ fn: string; anon: boolean; authenticated: boolean }[]>`
      select p.oid::regprocedure::text as fn,
             has_function_privilege('anon', p.oid, 'execute') as anon,
             has_function_privilege('authenticated', p.oid, 'execute') as authenticated
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'private'`;
    const byName = new Map(rows.map((r) => [r.fn.split('(')[0], r]));
    for (const op of [
      'create_campaign',
      'update_campaign',
      'set_campaign_status',
      'set_campaign_automation',
      'delete_campaign',
      'set_campaign_cvs',
      'add_campaign_context',
      'update_campaign_context',
      'delete_campaign_context',
      'add_campaign_fact',
      'update_campaign_fact',
      'delete_campaign_fact',
      'promote_campaign_fact',
      'update_professional_fact',
      'review_professional_fact',
      'delete_professional_fact',
    ]) {
      expect(byName.get(`private.${op}`), op).toMatchObject({ anon: false, authenticated: true });
    }
    for (const internal of [
      'lock_campaign',
      'lock_campaign_fact',
      'check_campaign_fields',
      'campaign_field_keys',
      'jsonb_text_list',
      'jsonb_text_or_null',
      'jsonb_int_or_null',
      'campaign_cvs_keep_primary',
      'valid_label_list',
      'valid_host_list',
      'insert_extracted_facts',
    ]) {
      expect(byName.get(`private.${internal}`), internal).toMatchObject({
        anon: false,
        authenticated: false,
      });
    }
    expect(rows.filter((r) => r.anon).map((r) => r.fn)).toEqual([
      'private.get_invitation_preview(bytea)',
    ]);
    const rls = await sql<{ relname: string }[]>`
      select relname from pg_class
      where relnamespace = 'public'::regnamespace and relkind = 'r' and not relrowsecurity`;
    expect(rls).toEqual([]);
  });

  it('creates a campaign with a clear target; every setting persists exactly', async () => {
    const created = await create(member, ws, {
      name: 'Frontend — Remote — UK',
      targetRole: 'Frontend Developer',
      targetIndustry: 'Fintech',
      targetLocation: 'United Kingdom',
      workArrangements: ['remote'],
      employmentTypes: ['full_time', 'contract'],
      experienceLevel: 'senior',
      salary: { min: 60000, max: 80000, currency: 'GBP', period: 'year' },
      targetCompanies: ['Monzo'],
      excludedCompanies: ['Agency Ltd'],
      excludedIndustries: ['Gambling'],
      requiredSkills: ['React', 'TypeScript'],
      preferredSkills: ['Next.js'],
      instructions: 'Prefer product companies.\nNo agencies.',
      discoveryFrequency: 'weekly',
    });
    const reread = await getCampaign(sql, admin, ws, created.id);
    expect(reread).toEqual({ ...created, permissions: reread.permissions });
    expect(reread).toMatchObject({
      name: 'Frontend — Remote — UK',
      targetRole: 'Frontend Developer',
      targetIndustry: 'Fintech',
      targetLocation: 'United Kingdom',
      workArrangements: ['remote'],
      employmentTypes: ['full_time', 'contract'],
      experienceLevel: 'senior',
      salary: { min: 60000, max: 80000, currency: 'GBP', period: 'year' },
      targetCompanies: ['Monzo'],
      excludedCompanies: ['Agency Ltd'],
      excludedIndustries: ['Gambling'],
      requiredSkills: ['React', 'TypeScript'],
      preferredSkills: ['Next.js'],
      instructions: 'Prefer product companies.\nNo agencies.',
      status: 'active',
      archivedAt: null,
      executionSettings: { discoveryFrequency: 'weekly' },
      // Phase 5: new campaigns start on full Autopilot, set by the workspace owner.
      automation: {
        mode: 'full',
        dailyCap: null,
        allowedActions: [],
        allowedDestinations: [],
        setBy: owner.userId,
      },
      createdBy: member.userId,
      cvs: [],
      primaryCv: null,
      progress: {
        opportunitiesDiscovered: 0,
        applicationsPrepared: 0,
        lastExecutionAt: null,
      },
      counts: { context: 0, facts: 0 },
    });
    expect(
      (await audit(created.id)).filter((e) => e.action !== 'campaign.autopilot_default'),
    ).toEqual([
      {
        action: 'campaign.created',
        actor: member.userId,
        metadata: { name: 'Frontend — Remote — UK', targetRole: 'Frontend Developer' },
      },
    ]);
    // Defaults.
    const plain = await create(member, ws);
    expect(plain).toMatchObject({
      targetIndustry: null,
      salary: null,
      workArrangements: [],
      executionSettings: { discoveryFrequency: 'manual' },
    });
  });

  it('the database validates fields independently of the API', async () => {
    const direct = (fields: unknown) =>
      withUserContext(
        sql,
        member,
        (tx) => tx`select private.create_campaign(${ws}, ${tx.json(fields as never)})`,
      );
    for (const bad of [
      { name: 'x' }, // no target role
      { name: 'x', target_role: 'r', unknown_key: 1 },
      { name: 'x', target_role: 'r', salary_min: 1 }, // currency/period missing
      {
        name: 'x',
        target_role: 'r',
        salary_min: 5,
        salary_max: 1,
        salary_currency: 'GBP',
        salary_period: 'year',
      },
      { name: 'x', target_role: 'r', work_arrangements: ['moon'] },
      { name: 'x', target_role: 'r', required_skills: ['a', 'A'] },
      { name: 'x', target_role: 'r', required_skills: [' padded'] },
      {
        name: 'x',
        target_role: 'r',
        salary_min: 'lots',
        salary_currency: 'GBP',
        salary_period: 'year',
      },
      { name: 'x', target_role: 'r', target_companies: ['A'], excluded_companies: ['A'] },
      { name: ' x', target_role: 'r' },
    ]) {
      await expect(direct(bad), JSON.stringify(bad)).rejects.toMatchObject({
        message: 'invalid_campaign',
      });
    }
    const taken = await create(member, ws, { name: 'Unique name' });
    await expect(create(admin, ws, { name: 'UNIQUE NAME' })).rejects.toMatchObject({
      code: 'CONFLICT',
      details: { reason: 'campaign_name_taken' },
    });
    // Same name in another workspace is fine (independent workspaces).
    await expect(create(outsider, other, { name: 'Unique name' })).resolves.toBeTruthy();
    expect(taken.name).toBe('Unique name');
  });

  it('updates only the fields sent and audits which ones changed', async () => {
    const c = await create(member, ws, {
      targetLocation: 'Berlin',
      salary: { min: 1000, currency: 'EUR', period: 'month' },
      requiredSkills: ['Vue'],
    });
    const updated = await updateCampaign(
      sql,
      admin,
      ws,
      c.id,
      updateCampaignInput.parse({ targetLocation: 'Munich', requiredSkills: ['Vue', 'Nuxt'] }),
    );
    expect(updated).toMatchObject({
      targetLocation: 'Munich',
      requiredSkills: ['Vue', 'Nuxt'],
      salary: { min: 1000, max: null, currency: 'EUR', period: 'month' },
      targetRole: c.targetRole,
    });
    const cleared = await updateCampaign(
      sql,
      member,
      ws,
      c.id,
      updateCampaignInput.parse({ salary: null, targetLocation: '' }),
    );
    expect(cleared).toMatchObject({ salary: null, targetLocation: null });
    // A no-op writes no audit entry.
    await updateCampaign(
      sql,
      member,
      ws,
      c.id,
      updateCampaignInput.parse({ requiredSkills: ['Vue', 'Nuxt'] }),
    );
    const entries = (await audit(c.id)).filter((e) => e.action === 'campaign.updated');
    expect(entries.map((e) => e.metadata)).toEqual([
      { fields: ['required_skills', 'target_location'] },
      { fields: ['salary_currency', 'salary_min', 'salary_period', 'target_location'] },
    ]);
  });

  it('campaigns are isolated per workspace (service, SQL and RLS)', async () => {
    const c = await create(member, ws);
    await expect(getCampaign(sql, outsider, ws, c.id)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(getCampaign(sql, outsider, other, c.id)).rejects.toMatchObject({
      details: { reason: 'campaign_not_found' },
    });
    await expect(
      updateCampaign(sql, outsider, other, c.id, updateCampaignInput.parse({ name: 'pwned' })),
    ).rejects.toMatchObject({ details: { reason: 'campaign_not_found' } });
    for (const call of [
      `select private.update_campaign('${c.id}', '{"name":"pwned"}'::jsonb)`,
      `select private.set_campaign_status('${c.id}', 'pause')`,
      `select private.delete_campaign('${c.id}', 'x')`,
      `select private.set_campaign_cvs('${c.id}', '{}'::uuid[], null)`,
      `select private.add_campaign_context('${c.id}', 'note', 'x', null)`,
      `select private.add_campaign_fact('${c.id}', 'skill', '{"name":"x"}'::jsonb)`,
      `select private.set_campaign_automation('${c.id}', 'approval_required', null, '{}', '{}')`,
    ]) {
      await expect(
        withUserContext(sql, outsider, (tx) => tx.unsafe(call)),
        call,
      ).rejects.toMatchObject({
        message: 'campaign_not_found',
      });
    }
    const seen = await withUserContext(
      sql,
      outsider,
      (tx) => tx`select
        (select count(*)::int from public.campaigns) as campaigns,
        (select count(*)::int from public.campaign_cvs) as cvs,
        (select count(*)::int from public.campaign_context) as context`,
    );
    expect(seen[0]).toEqual({ campaigns: 1, cvs: 0, context: 0 }); // only their own one
    expect((await listCampaigns(sql, outsider, other)).map((x) => x.id)).not.toContain(c.id);
    await expect(listCampaigns(sql, outsider, ws)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('lifecycle: pause, resume, archive (read-only), restore, delete — with safety rules', async () => {
    const c = await create(member, ws, { name: 'Lifecycle' });
    expect((await setCampaignStatus(sql, member, ws, c.id, 'pause')).status).toBe('paused');
    await expect(setCampaignStatus(sql, member, ws, c.id, 'pause')).rejects.toMatchObject({
      details: { reason: 'invalid_transition' },
    });
    expect((await setCampaignStatus(sql, admin, ws, c.id, 'resume')).status).toBe('active');
    await expect(setCampaignStatus(sql, member, ws, c.id, 'restore')).rejects.toMatchObject({
      details: { reason: 'invalid_transition' },
    });
    // Delete an active campaign: refused (pause or archive first).
    await expect(deleteCampaign(sql, member, ws, c.id, 'Lifecycle')).rejects.toMatchObject({
      details: { reason: 'campaign_active' },
    });
    // Archive: the creator (a member) may; another member may not.
    const someoneElses = await create(admin, ws);
    await expect(
      setCampaignStatus(sql, member, ws, someoneElses.id, 'archive'),
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await expect(
      setCampaignStatus(sql, member, ws, someoneElses.id, 'pause'),
    ).resolves.toMatchObject({
      status: 'paused',
    });
    const archived = await setCampaignStatus(sql, member, ws, c.id, 'archive');
    expect(archived).toMatchObject({ status: 'archived', permissions: { canEdit: false } });
    expect(archived.archivedAt).not.toBeNull();
    // Archived is read-only.
    for (const attempt of [
      () => updateCampaign(sql, member, ws, c.id, updateCampaignInput.parse({ name: 'x' })),
      () => setCampaignCvs(sql, member, ws, c.id, { cvIds: [], primaryCvId: null }),
      () => addCampaignContext(sql, member, ws, c.id, { kind: 'note', body: 'x' }),
      () =>
        addCampaignFact(
          sql,
          member,
          ws,
          c.id,
          addFactInput.parse({ category: 'skill', value: { name: 'Go' } }),
        ),
      () => setCampaignStatus(sql, member, ws, c.id, 'resume'),
      () => setCampaignAutomation(sql, owner, ws, c.id, automationInput.parse({ mode: 'full' })),
    ]) {
      await expect(attempt()).rejects.toMatchObject({ details: { reason: 'campaign_archived' } });
    }
    // Lists: archived campaigns are separate from current ones.
    expect((await listCampaigns(sql, member, ws, 'current')).map((x) => x.id)).not.toContain(c.id);
    expect((await listCampaigns(sql, member, ws, 'archived')).map((x) => x.id)).toContain(c.id);
    // Restore goes to paused, never straight to active.
    expect((await setCampaignStatus(sql, member, ws, c.id, 'restore')).status).toBe('paused');
    await setCampaignStatus(sql, member, ws, c.id, 'archive');
    // Delete: exact name, owner/admin/creator only.
    await expect(
      deleteCampaign(sql, member, ws, someoneElses.id, someoneElses.name),
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await expect(deleteCampaign(sql, member, ws, c.id, 'lifecycle')).rejects.toMatchObject({
      details: { reason: 'invalid_campaign' },
    });
    await addContextAndFactDirectly(c.id);
    await deleteCampaign(sql, member, ws, c.id, 'Lifecycle');
    await expect(getCampaign(sql, member, ws, c.id)).rejects.toMatchObject({
      details: { reason: 'campaign_not_found' },
    });
    const leftovers = await sql`
      select (select count(*)::int from public.campaign_context where campaign_id = ${c.id}) as ctx,
             (select count(*)::int from public.professional_facts where campaign_id = ${c.id}) as facts`;
    expect(leftovers[0]).toEqual({ ctx: 0, facts: 0 });
    expect(
      (await audit(c.id)).map((e) => e.action).filter((a) => a !== 'campaign.autopilot_default'),
    ).toEqual([
      'campaign.created',
      'campaign.paused',
      'campaign.resumed',
      'campaign.archived',
      'campaign.restored',
      'campaign.archived',
      'campaign.deleted',
    ]);
    // Admin can delete someone else's paused campaign.
    await deleteCampaign(sql, admin, ws, someoneElses.id, someoneElses.name);
  });

  /** Seeds context + a fact as the superuser, so deletion can be checked even when archived. */
  async function addContextAndFactDirectly(campaignId: string) {
    const [identity] = await sql<{ id: string }[]>`
      insert into public.professional_identities (workspace_id) values (${ws})
      on conflict (workspace_id) do update set workspace_id = excluded.workspace_id returning id`;
    await sql`insert into public.campaign_context (workspace_id, campaign_id, kind, body)
              values (${ws}, ${campaignId}, 'note', 'seeded')`;
    await sql`insert into public.professional_facts
                (workspace_id, identity_id, category, value, source, scope, campaign_id, verification_status)
              values (${ws}, ${identity!.id}, 'skill', '{"name":"Seeded"}', 'user', 'campaign',
                      ${campaignId}, 'user_provided')`;
  }

  it('campaign-specific CV selection: per campaign, same workspace, uploaded only, primary kept', async () => {
    const backend = await uploadCv(member, ws, 'Backend CV');
    const frontend = await uploadCv(member, ws, 'Frontend CV');
    const foreign = await uploadCv(outsider, other, 'Foreign CV');
    const a = await create(member, ws);
    const b = await create(member, ws);

    const withCvs = await setCampaignCvs(sql, member, ws, a.id, {
      cvIds: [backend.cvId, frontend.cvId],
      primaryCvId: frontend.cvId,
    });
    expect(withCvs.primaryCv).toMatchObject({
      cvId: frontend.cvId,
      title: 'Frontend CV',
      currentVersion: { versionNumber: 1, originalFilename: 'cv.pdf' },
    });
    expect(withCvs.cvs.map((c) => [c.title, c.isPrimary])).toEqual([
      ['Frontend CV', true],
      ['Backend CV', false],
    ]);
    // Campaign B is independent.
    await setCampaignCvs(sql, member, ws, b.id, {
      cvIds: [backend.cvId],
      primaryCvId: backend.cvId,
    });
    expect((await getCampaign(sql, member, ws, a.id)).primaryCv!.cvId).toBe(frontend.cvId);
    expect((await getCampaign(sql, member, ws, b.id)).primaryCv!.cvId).toBe(backend.cvId);
    // Switching primary.
    expect(
      (
        await setCampaignCvs(sql, member, ws, a.id, {
          cvIds: [backend.cvId, frontend.cvId],
          primaryCvId: backend.cvId,
        })
      ).primaryCv!.cvId,
    ).toBe(backend.cvId);
    // A CV from another workspace is not found (also blocked by the composite FK).
    await expect(
      setCampaignCvs(sql, member, ws, a.id, { cvIds: [foreign.cvId], primaryCvId: foreign.cvId }),
    ).rejects.toMatchObject({ details: { reason: 'cv_not_found' } });
    // A CV whose first upload never completed is not ready.
    const pending = await startCvUpload(deps(member), ws, {
      fileName: 'p.pdf',
      mimeType: 'application/pdf',
      sizeBytes: 100,
      title: 'Pending CV',
    });
    await expect(
      setCampaignCvs(sql, member, ws, a.id, { cvIds: [pending.cvId], primaryCvId: pending.cvId }),
    ).rejects.toMatchObject({ details: { reason: 'cv_not_ready' } });
    // SQL-level shape checks.
    for (const call of [
      `select private.set_campaign_cvs('${a.id}', array['${backend.cvId}']::uuid[], null)`,
      `select private.set_campaign_cvs('${a.id}', '{}'::uuid[], '${backend.cvId}')`,
      `select private.set_campaign_cvs('${a.id}', array['${backend.cvId}','${backend.cvId}']::uuid[], '${backend.cvId}')`,
    ]) {
      await expect(withUserContext(sql, member, (tx) => tx.unsafe(call))).rejects.toMatchObject({
        message: 'invalid_campaign_cvs',
      });
    }
    // A new version of a selected CV is used automatically (campaigns use the current version).
    await uploadCv(member, ws, '', backend.cvId);
    expect(
      (await getCampaign(sql, member, ws, a.id)).primaryCv!.currentVersion!.versionNumber,
    ).toBe(2);
    // Deleting the primary CV promotes the remaining one; the other campaign loses its only CV.
    await sql`delete from public.cvs where id = ${backend.cvId}`;
    expect((await getCampaign(sql, member, ws, a.id)).primaryCv!.cvId).toBe(frontend.cvId);
    expect((await getCampaign(sql, member, ws, b.id)).cvs).toEqual([]);
    // Clearing the selection.
    expect(
      (await setCampaignCvs(sql, member, ws, a.id, { cvIds: [], primaryCvId: null })).cvs,
    ).toEqual([]);
    expect((await audit(a.id)).filter((e) => e.action === 'campaign.cvs_changed')).toHaveLength(3);
  });

  it('campaign context records: add, edit, delete; scoped to their campaign', async () => {
    const a = await create(member, ws);
    const b = await create(member, ws);
    const entry = await addCampaignContext(sql, member, ws, a.id, {
      kind: 'constraint',
      body: 'No relocation',
      reviewAfter: '2027-06-01',
    });
    expect(entry).toMatchObject({
      kind: 'constraint',
      body: 'No relocation',
      source: 'user',
      verificationStatus: 'user_provided',
      confidence: null,
      scope: 'campaign',
      reviewAfter: '2027-06-01T00:00:00.000Z',
    });
    const edited = await updateCampaignContext(sql, admin, ws, a.id, entry.id, {
      body: 'No relocation outside London',
      reviewAfter: null,
    });
    expect(edited).toMatchObject({
      body: 'No relocation outside London',
      reviewAfter: null,
      kind: 'constraint',
    });
    // Not reachable through another campaign or workspace.
    await expect(
      updateCampaignContext(sql, member, ws, b.id, entry.id, { body: 'x' }),
    ).rejects.toMatchObject({ details: { reason: 'campaign_context_not_found' } });
    await expect(
      withUserContext(
        sql,
        outsider,
        (tx) => tx`select private.delete_campaign_context(${entry.id})`,
      ),
    ).rejects.toMatchObject({ message: 'campaign_context_not_found' });
    expect((await getCampaignContext(sql, member, ws, b.id)).context).toEqual([]);
    expect((await getCampaignContext(sql, member, ws, a.id)).context.map((x) => x.id)).toEqual([
      entry.id,
    ]);
    await deleteCampaignContext(sql, member, ws, a.id, entry.id);
    expect((await getCampaign(sql, member, ws, a.id)).counts.context).toBe(0);
    expect((await audit(entry.id)).map((e) => e.action)).toEqual([
      'campaign.context_added',
      'campaign.context_edited',
      'campaign.context_deleted',
    ]);
  });

  it('campaign facts never leak into the profile or other campaigns; promotion is explicit', async () => {
    const fresh = (await createWorkspace(sql, owner, { name: 'Facts' })).workspaceId;
    const a = await create(owner, fresh);
    const b = await create(owner, fresh);
    const fact = await addCampaignFact(
      sql,
      owner,
      fresh,
      a.id,
      addFactInput.parse({ category: 'skill', value: { name: 'TypeScript' } }),
    );
    expect(fact).toMatchObject({
      scope: 'campaign',
      campaignId: a.id,
      verificationStatus: 'user_provided',
    });
    // Not in the profile, not in campaign B.
    expect((await getProfile(sql, owner, fresh)).facts).toEqual([]);
    const bundleB = await getCampaignContext(sql, owner, fresh, b.id);
    expect(bundleB.campaignFacts).toEqual([]);
    expect(bundleB.identityFacts).toEqual([]);
    expect(
      (await getCampaignContext(sql, owner, fresh, a.id)).campaignFacts.map((f) => f.id),
    ).toEqual([fact.id]);
    // Identity paths cannot touch campaign facts (service and SQL).
    await expect(editFact(sql, owner, fresh, fact.id, { name: 'x' })).rejects.toMatchObject({
      details: { reason: 'fact_not_found' },
    });
    for (const call of [
      `select private.update_professional_fact('${fact.id}', '{"name":"x"}'::jsonb)`,
      `select private.delete_professional_fact('${fact.id}')`,
      `select private.review_professional_fact('${fact.id}', 'accept')`,
    ]) {
      await expect(withUserContext(sql, owner, (tx) => tx.unsafe(call))).rejects.toMatchObject({
        message: 'fact_not_found',
      });
    }
    // Campaign B cannot edit A's fact.
    await expect(
      editCampaignFact(sql, owner, fresh, b.id, fact.id, { name: 'Go' }),
    ).rejects.toMatchObject({
      details: { reason: 'fact_not_found' },
    });
    // A campaign fact does not stop CV extraction suggesting the same value for the identity.
    const cv = await uploadCv(owner, fresh, 'CV');
    await extractCvVersion(deps(owner), fresh, cv.cvId, cv.versionId);
    const pending = (await getProfile(sql, owner, fresh)).pending.map((f) => f.label);
    expect(pending).toContain('TypeScript');
    expect((await getProfile(sql, owner, fresh)).facts).toEqual([]); // still nothing auto-promoted
    // Edit and validation.
    expect(
      (await editCampaignFact(sql, owner, fresh, a.id, fact.id, { name: 'TypeScript 5' })).value,
    ).toEqual({
      name: 'TypeScript 5',
    });
    await expect(
      editCampaignFact(sql, owner, fresh, a.id, fact.id, { name: '' }),
    ).rejects.toMatchObject({
      details: { reason: 'invalid_fact' },
    });
    // Explicit promotion copies it into the identity, once.
    const { profileFactId } = await promoteCampaignFact(sql, owner, fresh, a.id, fact.id);
    const profile = await getProfile(sql, owner, fresh);
    expect(profile.facts).toEqual([
      expect.objectContaining({
        id: profileFactId,
        scope: 'professional_identity',
        campaignId: null,
        source: 'user',
        verificationStatus: 'user_provided',
        value: { name: 'TypeScript 5' },
      }),
    ]);
    await expect(promoteCampaignFact(sql, owner, fresh, a.id, fact.id)).rejects.toMatchObject({
      details: { reason: 'fact_exists' },
    });
    // Now campaign B sees it — as identity information, not as A's campaign fact.
    const after = await getCampaignContext(sql, owner, fresh, b.id);
    expect(after.identityFacts.map((f) => f.id)).toEqual([profileFactId]);
    expect(after.campaignFacts).toEqual([]);
    await deleteCampaignFact(sql, owner, fresh, a.id, fact.id);
    expect((await getProfile(sql, owner, fresh)).facts.map((f) => f.id)).toEqual([profileFactId]);
    expect((await audit(fact.id)).map((e) => e.action)).toEqual([
      'campaign.fact_added',
      'campaign.fact_edited',
      'campaign.fact_deleted',
    ]);
    expect((await audit(profileFactId)).map((e) => e.action)).toEqual(['campaign.fact_promoted']);
  });

  it('campaigns use only verified identity facts, and portfolio data only with reuse consent', async () => {
    const fresh = (await createWorkspace(sql, owner, { name: 'Reuse' })).workspaceId;
    const inv = await createInvitation(sql, owner, fresh, { email: member.email, role: 'member' });
    await acceptInvitation(sql, member, { token: inv.token });
    const c = await create(member, fresh);
    const [identity] = await sql<{ id: string }[]>`
      insert into public.professional_identities (workspace_id) values (${fresh}) returning id`;
    const [source] = await sql<{ id: string }[]>`
      insert into public.portfolio_sources (workspace_id, url, host, status)
      values (${fresh}, 'https://ada.dev', 'ada.dev', 'extracted') returning id`;
    await sql`insert into public.portfolio_projects (workspace_id, source_id, name, status)
              values (${fresh}, ${source!.id}, 'Engine', 'confirmed'),
                     (${fresh}, ${source!.id}, 'Maybe', 'suggested')`;
    await sql`insert into public.professional_facts
        (workspace_id, identity_id, category, value, source, source_portfolio_source_id,
         verification_status, confidence)
      values
        (${fresh}, ${identity!.id}, 'skill', '{"name":"From portfolio"}', 'portfolio', ${source!.id}, 'user_verified', 0.9),
        (${fresh}, ${identity!.id}, 'skill', '{"name":"Unverified"}', 'portfolio', ${source!.id}, 'ai_extracted_unverified', 0.9)`;
    await sql`insert into public.professional_facts
        (workspace_id, identity_id, category, value, source, verification_status)
      values (${fresh}, ${identity!.id}, 'skill', '{"name":"Typed by user"}', 'user', 'user_provided')`;

    let bundle = await getCampaignContext(sql, member, fresh, c.id);
    expect(bundle.identityFacts.map((f) => f.label)).toEqual(['Typed by user']);
    expect(bundle.portfolioProjects).toEqual([]);

    await expect(setPortfolioReuse(sql, member, fresh, source!.id, true)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await setPortfolioReuse(sql, owner, fresh, source!.id, true);
    bundle = await getCampaignContext(sql, member, fresh, c.id);
    expect(bundle.identityFacts.map((f) => f.label).sort()).toEqual([
      'From portfolio',
      'Typed by user',
    ]);
    expect(bundle.portfolioProjects.map((p) => p.name)).toEqual(['Engine']);

    await setPortfolioReuse(sql, owner, fresh, source!.id, false);
    bundle = await getCampaignContext(sql, member, fresh, c.id);
    expect(bundle.identityFacts.map((f) => f.label)).toEqual(['Typed by user']);
    expect(bundle.portfolioProjects).toEqual([]);
  });

  it('automation: Autopilot by default (phase 5); Ask first on request; only owners/admins enable limited or full; audited with who and when', async () => {
    // A member cannot create a fully automated campaign (service and SQL).
    await expect(create(member, ws, { automation: { mode: 'full' } })).rejects.toMatchObject({
      code: 'FORBIDDEN',
      details: { reason: 'automation_forbidden' },
    });
    const before = (await sql<{ n: number }[]>`select count(*)::int as n from public.campaigns`)[0]!
      .n;
    expect(before).toBeGreaterThan(0);

    const full = await create(owner, ws, { automation: { mode: 'full' } });
    expect(full.automation).toMatchObject({ mode: 'full', setBy: owner.userId });
    expect(full.automation.setAt).not.toBeNull();
    expect(campaignRequiresApproval(full, { type: 'send_email', destination: 'a@b.com' })).toBe(
      false,
    );

    const auto = await create(member, ws);
    expect(auto.automation).toMatchObject({ mode: 'full', setBy: owner.userId });
    expect(campaignRequiresApproval(auto, { type: 'submit_application' })).toBe(false);
    // Anyone can ask for Ask first, at creation or later.
    const c = await create(member, ws, { automation: { mode: 'approval_required' } });
    expect(c.automation.mode).toBe('approval_required');
    expect(campaignRequiresApproval(c, { type: 'submit_application' })).toBe(true);
    // The workspace's manual-approval switch overrides Autopilot (mirrors the database).
    expect(
      campaignRequiresApproval({ ...auto, manualApproval: true }, { type: 'send_email' }),
    ).toBe(true);
    await expect(
      setCampaignAutomation(sql, member, ws, c.id, automationInput.parse({ mode: 'full' })),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      withUserContext(
        sql,
        member,
        (tx) =>
          tx`select private.set_campaign_automation(${c.id}, 'limited', 3, array['send_email'], '{}')`,
      ),
    ).rejects.toMatchObject({ message: 'forbidden' });

    const limited = await setCampaignAutomation(
      sql,
      admin,
      ws,
      c.id,
      automationInput.parse({
        mode: 'limited',
        dailyCap: 3,
        allowedActions: ['submit_application'],
        allowedDestinations: ['greenhouse.io'],
      }),
    );
    expect(limited.automation).toMatchObject({
      mode: 'limited',
      dailyCap: 3,
      allowedActions: ['submit_application'],
      allowedDestinations: ['greenhouse.io'],
      setBy: admin.userId,
    });
    const usage = { externalActionsToday: 0 };
    expect(
      campaignRequiresApproval(
        limited,
        { type: 'submit_application', destination: 'https://boards.greenhouse.io/x' },
        usage,
      ),
    ).toBe(false);
    expect(
      campaignRequiresApproval(
        limited,
        { type: 'send_email', destination: 'x@greenhouse.io' },
        usage,
      ),
    ).toBe(true);
    // Paused campaigns never act on their own.
    const paused = await setCampaignStatus(sql, member, ws, c.id, 'pause');
    expect(
      campaignRequiresApproval(
        paused,
        { type: 'submit_application', destination: 'greenhouse.io' },
        usage,
      ),
    ).toBe(true);
    await setCampaignStatus(sql, member, ws, c.id, 'resume');

    // SQL refuses incomplete limited settings and bad hosts.
    for (const call of [
      `select private.set_campaign_automation('${c.id}', 'limited', null, array['send_email'], '{}')`,
      `select private.set_campaign_automation('${c.id}', 'limited', 3, '{}', '{}')`,
      `select private.set_campaign_automation('${c.id}', 'limited', 3, array['wire_money'], '{}')`,
      `select private.set_campaign_automation('${c.id}', 'limited', 3, array['send_email'], array['http://x.com'])`,
      `select private.set_campaign_automation('${c.id}', 'yolo', null, '{}', '{}')`,
    ]) {
      await expect(
        withUserContext(sql, owner, (tx) => tx.unsafe(call)),
        call,
      ).rejects.toMatchObject({
        message: 'invalid_automation',
      });
    }
    // Any member may lower it back to asking first; a repeat is not re-audited.
    const lowered = await setCampaignAutomation(
      sql,
      member,
      ws,
      c.id,
      automationInput.parse({ mode: 'approval_required' }),
    );
    expect(lowered.automation).toMatchObject({
      mode: 'approval_required',
      dailyCap: null,
      allowedActions: [],
      allowedDestinations: [],
      setBy: member.userId,
    });
    await setCampaignAutomation(
      sql,
      member,
      ws,
      c.id,
      automationInput.parse({ mode: 'approval_required' }),
    );
    const changes = (await audit(c.id)).filter((e) => e.action === 'campaign.automation_changed');
    expect(changes.map((e) => [e.actor, e.metadata.from, e.metadata.to])).toEqual([
      // Asking for Ask first at creation replaces the Autopilot default (audited).
      [member.userId, 'full', 'approval_required'],
      [admin.userId, 'approval_required', 'limited'],
      [member.userId, 'limited', 'approval_required'],
    ]);
    // Created on Autopilot by default (audited); asking for full again changes nothing.
    expect((await audit(full.id)).map((e) => e.action).sort()).toEqual([
      'campaign.autopilot_default',
      'campaign.created',
    ]);
  });

  it('enforces the per-workspace campaign limit', async () => {
    const fresh = (await createWorkspace(sql, owner, { name: 'Limits' })).workspaceId;
    await sql`
      insert into public.campaigns (workspace_id, name, target_role)
      select ${fresh}, 'Seed ' || g, 'Role' from generate_series(1, 100) g`;
    await expect(create(owner, fresh)).rejects.toMatchObject({
      details: { reason: 'limit_reached' },
    });
  });
});
