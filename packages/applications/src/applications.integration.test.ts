/**
 * M9 database integration tests against a real Postgres (TEST_DATABASE_URL, a THROWAWAY
 * server; the suite creates and drops its own database). The AI provider is the
 * TEST-ONLY scripted stand-in. Covers grants and RLS for the new tables, applications
 * with the campaign's CV version, grounded AI drafts on the usage ledger with rate
 * limits, user edits, the approval flow (ask first, approve/reject/cancel, supersede on
 * edit, duplicate prevention), Autopilot (full and limited, daily cap, setter demoted),
 * tracking stages, the audit trail and SQL/TypeScript parity of the approval decision.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { TestOnlyScriptedAiProvider } from '@zuilt/ai/testing';
import {
  createCampaign,
  automationInput,
  createCampaignInput,
  getCampaign,
  setCampaignAutomation,
  setCampaignStatus,
} from '@zuilt/campaigns';
import { approvalDecision, destinationHost } from '@zuilt/campaigns/model';
import { withUserContext, type Sql } from '@zuilt/db';
import { createTestDatabase, insertAuthUser, type TestDatabase } from '@zuilt/db/testing';
import { addFact } from '@zuilt/identity';
import {
  acceptInvitation,
  changeMemberRole,
  createInvitation,
  createWorkspace,
} from '@zuilt/workspaces';
import {
  cancelApproval,
  createApplication,
  decideApproval,
  generateApplicationDocument,
  getApplication,
  listApplications,
  listApprovals,
  requestApproval,
  saveApplicationDocument,
  setApplicationCv,
  setApplicationStage,
  updateApplicationNotes,
} from './service';

const baseUrl = process.env.TEST_DATABASE_URL;
type Actor = { userId: string; email: string };

describe.skipIf(!baseUrl)('applications and approvals (TEST_DATABASE_URL)', () => {
  let db: TestDatabase;
  let sql: Sql;
  let owner: Actor;
  let admin: Actor;
  let member: Actor;
  let outsider: Actor;
  let ws: string;
  let otherWs: string;
  let seq = 0;

  const actor = (u: { id: string; email: string }): Actor => ({ userId: u.id, email: u.email });

  const newCampaign = (a: Actor, over: Record<string, unknown> = {}) =>
    createCampaign(
      sql,
      a,
      ws,
      createCampaignInput.parse({
        name: `Campaign ${++seq}`,
        targetRole: 'Frontend Developer',
        targetLocation: 'Lagos',
        requiredSkills: ['React'],
        ...over,
      }),
    );

  async function insertOpportunity(campaignId: string, over: Record<string, unknown> = {}) {
    const n = ++seq;
    const url = `https://jobs.acme.com/${n}`;
    const [row] = await sql<{ id: string }[]>`
      insert into public.opportunities (
        workspace_id, campaign_id, title, company, location, description, required_skills,
        application_url, source_url, source_host, source_provider, retrieved_via, verification,
        fetched_at, url_key, fingerprint
      ) values (
        ${(over.workspaceId as string) ?? ws}, ${campaignId}, ${'Frontend Engineer'}, 'Acme', 'Lagos',
        'Acme builds payments with React and Kubernetes.', ${['React', 'Kubernetes']},
        ${url}, ${url}, 'jobs.acme.com', 'serper', 'listing_page', 'verified', now(),
        ${`jobs.acme.com/${n}`}, ${`frontend engineer|acme|${n}`}
      ) returning id`;
    return row!.id;
  }

  /** A CV with an uploaded version, selected as the campaign's primary CV. */
  async function insertCv(campaignId: string, title: string, primary = true) {
    const [cv] = await sql<{ id: string }[]>`
      insert into public.cvs (workspace_id, title, created_by) values (${ws}, ${title}, ${owner.userId})
      returning id`;
    const [v] = await sql<{ id: string }[]>`
      insert into public.cv_versions (
        cv_id, workspace_id, version_number, storage_path, original_filename, mime_type,
        declared_size_bytes, size_bytes, sha256, upload_status, upload_expires_at, uploaded_at
      ) values (
        ${cv!.id}, ${ws}, 1, ${`${ws}/${cv!.id}/1.pdf`}, 'cv.pdf', 'application/pdf', 100, 100,
        ${Buffer.alloc(32, 1)}, 'uploaded', now() + interval '1 hour', now()
      ) returning id`;
    await sql`update public.cvs set current_version_id = ${v!.id} where id = ${cv!.id}`;
    await sql`
      insert into public.campaign_cvs (campaign_id, cv_id, workspace_id, is_primary)
      values (${campaignId}, ${cv!.id}, ${ws}, ${primary})`;
    return { cvId: cv!.id, versionId: v!.id };
  }

  /** Scripted AI: grounded paragraph citing the Paystack fact plus an invented one. */
  const coverLetterAi = (extra: { text: string; refs: string[] }[] = []) =>
    new TestOnlyScriptedAiProvider((request) => {
      const prompt = request.messages[1]!.content;
      const ref = /\[(S\d+)\] \(experience/.exec(prompt)?.[1] ?? 'S1';
      return {
        data: {
          paragraphs: [
            { text: 'I am applying for the Frontend Engineer role at Acme.', refs: [] },
            { text: 'At Paystack I built the merchant dashboard in React.', refs: [ref] },
            ...extra,
          ],
        },
      };
    });

  const auditCount = async (action: string, targetId: string) =>
    (
      await sql<{ n: number }[]>`
        select count(*)::int as n from public.audit_logs where action = ${action} and target_id = ${targetId}`
    )[0]!.n;

  beforeAll(async () => {
    db = await createTestDatabase(baseUrl!, 'applications');
    // This suite covers Ask first and explicit Autopilot; new campaigns start on Autopilot
    // (phase 5), which has its own suite.
    await db.sql`alter table public.campaigns disable trigger campaigns_autopilot_default`;
    sql = db.sql;
    owner = actor(await insertAuthUser(sql, { email: 'owner@m9.test', displayName: 'Ada' }));
    admin = actor(await insertAuthUser(sql, { email: 'admin@m9.test' }));
    member = actor(await insertAuthUser(sql, { email: 'member@m9.test' }));
    outsider = actor(await insertAuthUser(sql, { email: 'outsider@m9.test' }));
    ws = (await createWorkspace(sql, owner, { name: 'Ada' })).workspaceId;
    otherWs = (await createWorkspace(sql, outsider, { name: 'Other' })).workspaceId;
    for (const [who, role] of [
      [admin, 'admin'],
      [member, 'member'],
    ] as const) {
      const inv = await createInvitation(sql, owner, ws, { email: who.email, role });
      await acceptInvitation(sql, who, { token: inv.token });
    }
    await addFact(sql, owner, ws, { category: 'name', value: { fullName: 'Ada Obi' } } as never);
    await addFact(sql, owner, ws, { category: 'skill', value: { name: 'React' } } as never);
    await addFact(sql, owner, ws, {
      category: 'experience',
      value: {
        title: 'Frontend Developer',
        organization: 'Paystack',
        description: 'Built the merchant dashboard in React.',
      },
    } as never);
  }, 60_000);

  afterAll(async () => {
    await db?.drop();
  });

  // Each test starts with fresh AI draft limits.
  beforeEach(async () => {
    if (sql) await sql`update public.ai_usage_events set created_at = now() - interval '2 days'`;
  });

  it('grants: tables are read-only for members, RLS on, only member functions granted', async () => {
    const tables = ['applications', 'application_documents', 'approvals', 'application_events'];
    for (const table of tables) {
      for (const stmt of [
        `delete from public.${table}`,
        `update public.${table} set workspace_id = workspace_id`,
        `insert into public.${table} (workspace_id) values ('${ws}')`,
      ]) {
        await expect(withUserContext(sql, owner, (tx) => tx.unsafe(stmt))).rejects.toMatchObject({
          code: '42501',
        });
      }
    }
    const rls = await sql<{ relrowsecurity: boolean }[]>`
      select relrowsecurity from pg_class
      where relnamespace = 'public'::regnamespace and relname in ${sql(tables)}`;
    expect(rls).toHaveLength(4);
    expect(rls.every((r) => r.relrowsecurity)).toBe(true);
    const privs = await sql<{ fn: string; anon: boolean; authenticated: boolean }[]>`
      select p.oid::regprocedure::text as fn,
             has_function_privilege('anon', p.oid, 'execute') as anon,
             has_function_privilege('authenticated', p.oid, 'execute') as authenticated
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'private'`;
    const byName = new Map(privs.map((r) => [r.fn.split('(')[0], r]));
    for (const granted of [
      'create_application',
      'set_application_cv',
      'begin_application_ai_call',
      'save_application_document',
      'request_application_approval',
      'decide_approval',
      'cancel_approval',
      'set_application_stage',
      'update_application_notes',
    ]) {
      expect(byName.get(`private.${granted}`), granted).toMatchObject({
        anon: false,
        authenticated: true,
      });
    }
    for (const internal of [
      'lock_application',
      'add_application_event',
      'close_open_approvals',
      'approval_decision',
      'destination_host',
      'application_cv_snapshot',
    ]) {
      expect(byName.get(`private.${internal}`), internal).toMatchObject({
        anon: false,
        authenticated: false,
      });
    }
  });

  it('creates an application with the campaign’s CV version, once, inside the workspace only', async () => {
    const c = await newCampaign(owner);
    const { versionId } = await insertCv(c.id, 'Main CV');
    const opp = await insertOpportunity(c.id);
    const app = await createApplication(sql, member, ws, c.id, { opportunityId: opp });
    expect(app).toMatchObject({ stage: 'draft', cvLabel: 'Main CV · v1 · cv.pdf', documents: [] });
    const [row] = await sql<{ cv_version_id: string }[]>`
      select cv_version_id from public.applications where id = ${app.id}`;
    expect(row!.cv_version_id).toBe(versionId);
    const [o] = await sql<
      { status: string }[]
    >`select status from public.opportunities where id = ${opp}`;
    expect(o!.status).toBe('shortlisted');

    await expect(
      createApplication(sql, owner, ws, c.id, { opportunityId: opp }),
    ).rejects.toMatchObject({ details: { reason: 'application_exists' } });
    await expect(
      createApplication(sql, outsider, ws, c.id, { opportunityId: opp }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(getApplication(sql, outsider, ws, app.id)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    await expect(getApplication(sql, outsider, otherWs, app.id)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    const seen = await withUserContext(
      sql,
      outsider,
      (tx) => tx`select id from public.applications`,
    );
    expect(seen).toHaveLength(0);

    // A CV not selected for the campaign cannot be used.
    const other = await newCampaign(owner);
    const { cvId: foreignCv } = await insertCv(other.id, 'Other CV');
    await expect(setApplicationCv(sql, owner, ws, app.id, foreignCv)).rejects.toMatchObject({
      details: { reason: 'cv_not_found' },
    });
    const campaign = await getCampaign(sql, owner, ws, c.id);
    expect(campaign.progress.applicationsPrepared).toBe(1);
    expect((await listApplications(sql, owner, ws, { campaignId: c.id })).map((a) => a.id)).toEqual(
      [app.id],
    );

    await setCampaignStatus(sql, owner, ws, c.id, 'archive');
    const opp2 = await insertOpportunity(c.id);
    await expect(
      createApplication(sql, owner, ws, c.id, { opportunityId: opp2 }),
    ).rejects.toMatchObject({ details: { reason: 'campaign_archived' } });
  });

  it('writes grounded AI drafts on the usage ledger; invented statements are removed', async () => {
    const c = await newCampaign(owner);
    const opp = await insertOpportunity(c.id);
    const app = await createApplication(sql, owner, ws, c.id, { opportunityId: opp });
    const ai = coverLetterAi([
      { text: 'I also have 8 years of Kubernetes experience at Google.', refs: ['S1'] },
    ]);
    const doc = await generateApplicationDocument(sql, owner, ai, ws, app.id, {
      kind: 'cover_letter',
    });
    expect(doc).toMatchObject({
      kind: 'cover_letter',
      version: 1,
      generatedBy: 'ai',
      groundingStatus: 'needs_review',
    });
    expect(doc.body).toContain('Paystack');
    expect(doc.body).not.toContain('Google');
    expect(doc.body).toContain('Ada Obi');
    expect(doc.grounding.removed).toHaveLength(1);
    expect(doc.contentSha256).toMatch(/^[0-9a-f]{64}$/);
    // The prompt carried only this campaign's scope and the fenced listing.
    expect(ai.requests[0]!.messages[1]!.content).toContain('<<<OPENING');
    const [usage] = await sql<
      { feature: string; status: string; application_id: string; input_tokens: number }[]
    >`
      select feature, status, application_id, input_tokens from public.ai_usage_events
      where application_id = ${app.id}`;
    expect(usage).toMatchObject({
      feature: 'application_document',
      status: 'succeeded',
      application_id: app.id,
      input_tokens: 100,
    });
    expect(await auditCount('application.document_saved', app.id)).toBe(1);

    // Ungrounded output is discarded and the call is recorded as failed.
    const bad = new TestOnlyScriptedAiProvider(() => ({
      data: { paragraphs: [{ text: 'I worked at Google for 10 years.', refs: [] }] },
    }));
    await expect(
      generateApplicationDocument(sql, owner, bad, ws, app.id, { kind: 'cover_letter' }),
    ).rejects.toMatchObject({ details: { reason: 'ungrounded_output' } });
    const failed = await sql<{ failure_reason: string }[]>`
      select failure_reason from public.ai_usage_events
      where application_id = ${app.id} and status = 'failed'`;
    expect(failed.map((f) => f.failure_reason)).toEqual(['ungrounded_output']);

    // Provider errors map to a typed failure; nothing is saved.
    const broken = new TestOnlyScriptedAiProvider(() => ({ error: new Error('boom') }));
    await expect(
      generateApplicationDocument(sql, owner, broken, ws, app.id, { kind: 'outreach_message' }),
    ).rejects.toMatchObject({ details: { reason: 'ai_failed' } });

    // Not configured: honest refusal, no ledger row.
    const before = (await sql`select id from public.ai_usage_events`).length;
    await expect(
      generateApplicationDocument(
        sql,
        owner,
        new TestOnlyScriptedAiProvider(() => ({ data: {} }), false),
        ws,
        app.id,
        { kind: 'cover_letter' },
      ),
    ).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      details: { reason: 'ai_not_configured' },
    });
    expect((await sql`select id from public.ai_usage_events`).length).toBe(before);

    // A person's edit is a new version with warnings, nothing removed.
    const edit = await saveApplicationDocument(sql, member, ws, app.id, {
      kind: 'cover_letter',
      text: 'Dear team,\n\nI know Docker well.',
    });
    expect(edit).toMatchObject({ version: 2, generatedBy: 'user', groundingStatus: 'user_edited' });
    expect(edit.grounding.warnings.join(' ')).toContain('Docker');
    const detail = await getApplication(sql, owner, ws, app.id);
    expect(detail.documents.map((d) => [d.kind, d.version])).toEqual([['cover_letter', 2]]);
    expect(detail.versions).toHaveLength(2);
  });

  it('refuses to draft without any provided or verified information in scope', async () => {
    const lonelyWs = (await createWorkspace(sql, outsider, { name: 'Empty' })).workspaceId;
    const c = await createCampaign(
      sql,
      outsider,
      lonelyWs,
      createCampaignInput.parse({ name: 'Empty', targetRole: 'Designer' }),
    );
    const opp = await insertOpportunity(c.id, { workspaceId: lonelyWs });
    const app = await createApplication(sql, outsider, lonelyWs, c.id, { opportunityId: opp });
    await expect(
      generateApplicationDocument(sql, outsider, coverLetterAi(), lonelyWs, app.id, {
        kind: 'cover_letter',
      }),
    ).rejects.toMatchObject({ details: { reason: 'profile_incomplete' } });
  });

  it('rate limits AI drafts per member and blocks parallel drafts per application', async () => {
    const c = await newCampaign(owner);
    const app = await createApplication(sql, admin, ws, c.id, {
      opportunityId: await insertOpportunity(c.id),
    });
    await sql`
      insert into public.ai_usage_events (workspace_id, user_id, application_id, feature, provider, model, status, finished_at)
      select ${ws}, ${admin.userId}, ${app.id}, 'application_document', 'gemini', 'm', 'succeeded', now()
      from generate_series(1, 5)`;
    await expect(
      generateApplicationDocument(sql, admin, coverLetterAi(), ws, app.id, {
        kind: 'cover_letter',
      }),
    ).rejects.toMatchObject({
      code: 'RATE_LIMITED',
      details: { reason: 'application_ai_rate_limited' },
    });
    await sql`update public.ai_usage_events set created_at = now() - interval '2 hours' where user_id = ${admin.userId}`;
    await sql`
      insert into public.ai_usage_events (workspace_id, user_id, application_id, feature, provider, model)
      values (${ws}, ${owner.userId}, ${app.id}, 'application_document', 'gemini', 'm')`;
    await expect(
      generateApplicationDocument(sql, admin, coverLetterAi(), ws, app.id, {
        kind: 'cover_letter',
      }),
    ).rejects.toMatchObject({ details: { reason: 'application_ai_busy' } });
    await sql`update public.ai_usage_events set status = 'failed', finished_at = now(), failure_reason = 'x'
      where status = 'started'`;
    // Agent turns do not count against draft limits.
    await sql`
      insert into public.ai_usage_events (workspace_id, user_id, feature, provider, model, status, finished_at)
      select ${ws}, ${admin.userId}, 'agent_turn', 'gemini', 'm', 'succeeded', now() from generate_series(1, 6)`;
    await expect(
      generateApplicationDocument(sql, admin, coverLetterAi(), ws, app.id, {
        kind: 'cover_letter',
      }),
    ).resolves.toMatchObject({ version: 1 });
  });

  it('ask first: approvals wait for a person, are audited, and cover exact content', async () => {
    const c = await newCampaign(owner);
    const opp = await insertOpportunity(c.id);
    const app = await createApplication(sql, member, ws, c.id, { opportunityId: opp });

    await expect(
      requestApproval(sql, member, ws, app.id, { actionType: 'submit_application' }),
    ).rejects.toMatchObject({ details: { reason: 'document_missing' } });
    await generateApplicationDocument(sql, member, coverLetterAi(), ws, app.id, {
      kind: 'cover_letter',
    });

    const pending = await requestApproval(sql, member, ws, app.id, {
      actionType: 'submit_application',
    });
    expect(pending).toMatchObject({
      status: 'pending',
      authorizationKind: null,
      automationMode: 'approval_required',
      decisionReason: 'approval_mode',
      executionStatus: 'not_started',
      canDecide: true,
    });
    expect(pending.destination).toMatch(/^https:\/\/jobs\.acme\.com\/\d+$/);
    expect(pending.payloadSummary.documents).toHaveLength(1);
    expect((await getApplication(sql, member, ws, app.id)).application.stage).toBe(
      'pending_approval',
    );

    // No duplicates: one open approval per action.
    await expect(
      requestApproval(sql, member, ws, app.id, { actionType: 'submit_application' }),
    ).rejects.toMatchObject({ details: { reason: 'approval_exists' } });

    // A different member cannot decide someone else's approval; admins can.
    const otherMember = actor(await insertAuthUser(sql, { email: 'member2@m9.test' }));
    const inv = await createInvitation(sql, owner, ws, {
      email: otherMember.email,
      role: 'member',
    });
    await acceptInvitation(sql, otherMember, { token: inv.token });
    await expect(
      decideApproval(sql, otherMember, ws, pending.id, { decision: 'approve' }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(
      (await listApprovals(sql, otherMember, ws)).find((a) => a.id === pending.id)?.canDecide,
    ).toBe(false);
    await expect(
      decideApproval(sql, outsider, ws, pending.id, { decision: 'approve' }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });

    // Editing the covered draft supersedes the approval and returns the application to draft.
    await saveApplicationDocument(sql, member, ws, app.id, {
      kind: 'cover_letter',
      text: 'Edited letter.',
    });
    const afterEdit = await getApplication(sql, member, ws, app.id);
    expect(afterEdit.application.stage).toBe('draft');
    expect(afterEdit.approvals[0]).toMatchObject({ id: pending.id, status: 'superseded' });
    await expect(
      decideApproval(sql, admin, ws, pending.id, { decision: 'approve' }),
    ).rejects.toMatchObject({ details: { reason: 'approval_closed' } });

    // Ask again, then reject with a note.
    const second = await requestApproval(sql, member, ws, app.id, {
      actionType: 'submit_application',
    });
    const rejected = await decideApproval(sql, admin, ws, second.id, {
      decision: 'reject',
      note: 'Tone is too casual.',
    });
    expect(rejected).toMatchObject({ status: 'rejected', decisionNote: 'Tone is too casual.' });
    expect(rejected.decidedBy?.id).toBe(admin.userId);
    expect((await getApplication(sql, member, ws, app.id)).application.stage).toBe('draft');
    expect(await auditCount('approval.rejected', app.id)).toBe(1);

    // Ask a third time, approve as the requester.
    const third = await requestApproval(sql, member, ws, app.id, {
      actionType: 'submit_application',
    });
    const approved = await decideApproval(sql, member, ws, third.id, { decision: 'approve' });
    expect(approved).toMatchObject({
      status: 'approved',
      authorizationKind: 'user_approval',
      executionStatus: 'not_started',
      executedAt: null,
    });
    expect((await getApplication(sql, member, ws, app.id)).application.stage).toBe('approved');
    expect(await auditCount('approval.requested', app.id)).toBe(3);
    expect(await auditCount('approval.approved', app.id)).toBe(1);
    expect(await auditCount('approval.superseded', app.id)).toBe(1);
    const [audit] = await sql<{ actor_user_id: string; metadata: Record<string, unknown> }[]>`
      select actor_user_id, metadata from public.audit_logs
      where action = 'approval.approved' and target_id = ${app.id}`;
    expect(audit).toMatchObject({
      actor_user_id: member.userId,
      metadata: {
        approvalId: third.id,
        actionType: 'submit_application',
        payloadSha256: third.payloadSha256,
      },
    });
    // Approved and not executed: still blocks a duplicate.
    await expect(
      requestApproval(sql, member, ws, app.id, { actionType: 'submit_application' }),
    ).rejects.toMatchObject({ details: { reason: 'approval_exists' } });

    // Cancelling the approval re-opens the action; the event timeline has it all.
    const cancelled = await cancelApproval(sql, member, ws, third.id);
    expect(cancelled.status).toBe('cancelled');
    const events = (await getApplication(sql, owner, ws, app.id)).events.map((e) => e.kind);
    expect(events).toEqual(
      expect.arrayContaining([
        'application.created',
        'application.document_saved',
        'approval.requested',
        'approval.superseded',
        'approval.rejected',
        'approval.approved',
        'approval.cancelled',
      ]),
    );
  });

  it('validates destinations and needs an active campaign to ask', async () => {
    const c = await newCampaign(owner);
    const app = await createApplication(sql, owner, ws, c.id, {
      opportunityId: await insertOpportunity(c.id),
    });
    await generateApplicationDocument(
      sql,
      owner,
      new TestOnlyScriptedAiProvider(() => ({
        data: {
          paragraphs: [
            { text: 'I would love to talk about the Frontend Engineer role.', refs: [] },
          ],
        },
      })),
      ws,
      app.id,
      { kind: 'outreach_message', channel: 'email' },
    );
    for (const destination of [null, 'not-an-email', 'a b@x.com']) {
      await expect(
        requestApproval(sql, owner, ws, app.id, { actionType: 'send_email', destination }),
      ).rejects.toMatchObject({ details: { reason: 'invalid_destination' } });
    }
    await expect(
      requestApproval(sql, owner, ws, app.id, {
        actionType: 'submit_application',
        destination: 'javascript:alert(1)',
      }),
    ).rejects.toMatchObject({ code: expect.stringMatching(/CONFLICT|VALIDATION_ERROR/) });
    const ok = await requestApproval(sql, owner, ws, app.id, {
      actionType: 'send_email',
      destination: 'hr@acme.com',
    });
    expect(ok).toMatchObject({ status: 'pending', destinationHost: 'acme.com' });
    await setCampaignStatus(sql, owner, ws, c.id, 'pause');
    await expect(
      requestApproval(sql, owner, ws, app.id, {
        actionType: 'send_message',
        destination: 'https://linkedin.com/in/x',
      }),
    ).rejects.toMatchObject({ details: { reason: 'campaign_not_active' } });
    await expect(
      decideApproval(sql, owner, ws, ok.id, { decision: 'approve' }),
    ).rejects.toMatchObject({
      details: { reason: 'campaign_not_active' },
    });
    // Rejecting is always possible.
    await expect(
      decideApproval(sql, owner, ws, ok.id, { decision: 'reject' }),
    ).resolves.toMatchObject({
      status: 'rejected',
    });
  });

  it('Autopilot: approvals are granted automatically, audited, and stop when the setter loses the role', async () => {
    const c = await newCampaign(owner);
    await setCampaignAutomation(sql, admin, ws, c.id, automationInput.parse({ mode: 'full' }));
    const app = await createApplication(sql, member, ws, c.id, {
      opportunityId: await insertOpportunity(c.id),
    });
    await generateApplicationDocument(sql, member, coverLetterAi(), ws, app.id, {
      kind: 'cover_letter',
    });
    const auto = await requestApproval(sql, member, ws, app.id, {
      actionType: 'submit_application',
    });
    expect(auto).toMatchObject({
      status: 'approved',
      authorizationKind: 'automation_full',
      automationMode: 'full',
      decisionReason: 'automation_full',
      decidedBy: null,
      executionStatus: 'not_started',
    });
    expect(auto.decidedAt).not.toBeNull();
    expect((await getApplication(sql, member, ws, app.id)).application.stage).toBe('approved');
    expect(await auditCount('approval.requested', app.id)).toBe(1);
    expect(await auditCount('approval.auto_authorized', app.id)).toBe(1);
    await cancelApproval(sql, member, ws, auto.id);

    // The admin who turned Autopilot on is demoted: a person must approve again.
    await changeMemberRole(sql, owner, ws, admin.userId, { role: 'member' });
    const asked = await requestApproval(sql, member, ws, app.id, {
      actionType: 'submit_application',
    });
    expect(asked).toMatchObject({
      status: 'pending',
      decisionReason: 'automation_setter_not_authorized',
    });
    await changeMemberRole(sql, owner, ws, admin.userId, { role: 'admin' });

    // Switching back to ask first is allowed for anyone.
    const back = await setCampaignAutomation(
      sql,
      member,
      ws,
      c.id,
      automationInput.parse({ mode: 'approval_required' }),
    );
    expect(back.automation.mode).toBe('approval_required');
  });

  it('Autopilot within limits: action types, destinations and the daily cap', async () => {
    const c = await newCampaign(owner);
    await setCampaignAutomation(
      sql,
      owner,
      ws,
      c.id,
      automationInput.parse({
        mode: 'limited',
        dailyCap: 1,
        allowedActions: ['submit_application'],
        allowedDestinations: ['acme.com'],
      }),
    );
    const mk = async () => {
      const app = await createApplication(sql, owner, ws, c.id, {
        opportunityId: await insertOpportunity(c.id),
      });
      await generateApplicationDocument(sql, owner, coverLetterAi(), ws, app.id, {
        kind: 'cover_letter',
      });
      return app;
    };
    const a1 = await mk();
    const ok = await requestApproval(sql, owner, ws, a1.id, { actionType: 'submit_application' });
    expect(ok).toMatchObject({ status: 'approved', authorizationKind: 'automation_limited' });

    const a2 = await mk();
    const capped = await requestApproval(sql, owner, ws, a2.id, {
      actionType: 'submit_application',
    });
    expect(capped).toMatchObject({ status: 'pending', decisionReason: 'daily_cap_reached' });
    await cancelApproval(sql, owner, ws, capped.id);
    await sql`update public.approvals set decided_at = now() - interval '25 hours' where id = ${ok.id}`;

    const other = await requestApproval(sql, owner, ws, a2.id, {
      actionType: 'submit_application',
      destination: 'https://jobs.globex.com/9',
    });
    expect(other).toMatchObject({ status: 'pending', decisionReason: 'destination_not_allowed' });
  });

  it('tracking: applying cancels open approvals, stages move forward only, closed drafts are frozen', async () => {
    const c = await newCampaign(owner);
    const app = await createApplication(sql, owner, ws, c.id, {
      opportunityId: await insertOpportunity(c.id),
    });
    await generateApplicationDocument(sql, owner, coverLetterAi(), ws, app.id, {
      kind: 'cover_letter',
    });
    const pending = await requestApproval(sql, owner, ws, app.id, {
      actionType: 'submit_application',
    });
    await expect(
      setApplicationStage(sql, owner, ws, app.id, { stage: 'interviewing' }),
    ).rejects.toMatchObject({ details: { reason: 'invalid_stage_transition' } });
    const applied = await setApplicationStage(sql, owner, ws, app.id, {
      stage: 'applied',
      note: 'Applied on the company site.',
    });
    expect(applied).toMatchObject({ stage: 'applied', appliedVia: 'manual' });
    expect(applied.appliedAt).not.toBeNull();
    const detail = await getApplication(sql, owner, ws, app.id);
    expect(detail.approvals.find((a) => a.id === pending.id)?.status).toBe('cancelled');
    await expect(
      saveApplicationDocument(sql, owner, ws, app.id, { kind: 'cover_letter', text: 'late edit' }),
    ).rejects.toMatchObject({ details: { reason: 'application_closed' } });
    await expect(
      requestApproval(sql, owner, ws, app.id, { actionType: 'submit_application' }),
    ).rejects.toMatchObject({ details: { reason: 'application_closed' } });
    await setApplicationStage(sql, owner, ws, app.id, { stage: 'interviewing' });
    await setApplicationStage(sql, owner, ws, app.id, { stage: 'offer' });
    await setApplicationStage(sql, owner, ws, app.id, { stage: 'hired' });
    await expect(
      setApplicationStage(sql, owner, ws, app.id, { stage: 'withdrawn' }),
    ).rejects.toMatchObject({ details: { reason: 'invalid_stage_transition' } });
    expect(await listApplications(sql, owner, ws, { filter: 'closed' })).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: app.id, stage: 'hired' })]),
    );
    await updateApplicationNotes(sql, owner, ws, app.id, 'Start date in March.');
    expect((await getApplication(sql, owner, ws, app.id)).application.notes).toBe(
      'Start date in March.',
    );
    expect(await auditCount('application.stage_changed', app.id)).toBe(4);
  });

  it('SQL approval decision and destination host mirror the TypeScript helpers', async () => {
    for (const d of [
      'hr@acme.com',
      'HR@Jobs.Acme.com.',
      'https://jobs.acme.com/x?y=1',
      'http://user@evil.com/path',
      'acme.com',
      'ftp://acme.com',
      '',
      'not a host',
      'https://acme.com:8443/a',
    ]) {
      const [r] = await sql<{ h: string | null }[]>`select private.destination_host(${d}) as h`;
      expect(r!.h, d).toBe(destinationHost(d));
    }
    const cases: {
      status: 'active' | 'paused';
      mode: 'approval_required' | 'limited' | 'full';
      cap: number | null;
      actions: string[];
      dest: string[];
      action: string;
      to: string;
      today: number;
    }[] = [
      {
        status: 'active',
        mode: 'approval_required',
        cap: null,
        actions: [],
        dest: [],
        action: 'send_email',
        to: 'a@b.com',
        today: 0,
      },
      {
        status: 'paused',
        mode: 'full',
        cap: null,
        actions: [],
        dest: [],
        action: 'send_email',
        to: 'a@b.com',
        today: 0,
      },
      {
        status: 'active',
        mode: 'full',
        cap: null,
        actions: [],
        dest: [],
        action: 'send_email',
        to: 'a@b.com',
        today: 0,
      },
      {
        status: 'active',
        mode: 'full',
        cap: null,
        actions: [],
        dest: [],
        action: 'delete_all',
        to: 'a@b.com',
        today: 0,
      },
      {
        status: 'active',
        mode: 'limited',
        cap: 2,
        actions: ['send_email'],
        dest: [],
        action: 'submit_application',
        to: 'https://x.com',
        today: 0,
      },
      {
        status: 'active',
        mode: 'limited',
        cap: 2,
        actions: ['send_email'],
        dest: ['acme.com'],
        action: 'send_email',
        to: 'hr@jobs.acme.com',
        today: 1,
      },
      {
        status: 'active',
        mode: 'limited',
        cap: 2,
        actions: ['send_email'],
        dest: ['acme.com'],
        action: 'send_email',
        to: 'hr@notacme.com',
        today: 0,
      },
      {
        status: 'active',
        mode: 'limited',
        cap: 2,
        actions: ['send_email'],
        dest: ['acme.com'],
        action: 'send_email',
        to: 'garbage',
        today: 0,
      },
      {
        status: 'active',
        mode: 'limited',
        cap: 2,
        actions: ['send_email'],
        dest: [],
        action: 'send_email',
        to: 'x@y.com',
        today: 2,
      },
    ];
    const probe = await newCampaign(owner);
    for (const k of cases) {
      await sql`
        update public.campaigns set status = ${k.status}, automation_mode = ${k.mode},
          automation_daily_cap = ${k.cap}, automation_allowed_actions = ${k.actions}::text[],
          automation_allowed_destinations = ${k.dest}::text[],
          archived_at = null
        where id = ${probe.id}`;
      const [r] = await sql<{ required: boolean; reason: string }[]>`
        select d.required, d.reason from private.approval_decision(
          (select c from public.campaigns c where c.id = ${probe.id}), ${k.action}, ${k.to}, ${k.today}) d`;
      const ts = approvalDecision(
        {
          status: k.status,
          automation: {
            mode: k.mode,
            dailyCap: k.cap,
            allowedActions: k.actions as never,
            allowedDestinations: k.dest,
          },
        },
        { type: k.action as never, destination: k.to },
        { externalActionsToday: k.today },
      );
      expect({ required: r!.required, reason: r!.reason }, JSON.stringify(k)).toEqual(ts);
    }
  });
});
