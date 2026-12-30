/**
 * M10 database integration tests against a real Postgres (TEST_DATABASE_URL, a THROWAWAY
 * server; the suite creates and drops its own database). Google and Gmail are the TEST-ONLY
 * FakeGoogle behind an injected fetch: nothing reaches Google.
 *
 * Covers grants and RLS of the new tables, the OAuth connection (state + PKCE, single use,
 * encrypted refresh token, revoke on disconnect), execution of approved emails on the queue
 * (exactly the approved text, at most once, idempotent jobs), the approval re-check at the
 * moment of sending (superseded drafts, changed hashes, Autopilot switched off or its
 * owner/admin demoted), waiting for a Gmail connection, retries with dead letters, unknown
 * outcomes never retried, restart recovery, follow-ups and emailed applications.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  cancelApproval,
  cancelFollowUp,
  createApplication,
  decideApproval,
  getApplication,
  requestApproval,
  saveApplicationDocument,
  scheduleFollowUp,
  setApplicationStage,
} from '@zuilt/applications';
import {
  automationInput,
  createCampaign,
  createCampaignInput,
  setCampaignAutomation,
} from '@zuilt/campaigns';
import { withUserContext, type Sql } from '@zuilt/db';
import { createTestDatabase, insertAuthUser, type TestDatabase } from '@zuilt/db/testing';
import {
  acceptInvitation,
  changeMemberRole,
  createInvitation,
  createWorkspace,
} from '@zuilt/workspaces';
import {
  completeGmailConnection,
  disconnectGmail,
  getGmailIntegration,
  startGmailConnection,
} from './connections';
import { OPT_OUT_LINE } from './compose';
import { refreshTokenAad, TokenCipher } from './crypto';
import { createApprovalExecutionJobHandler } from './execution';
import { sha256Hex } from './google-oauth';
import { FakeGoogle } from './testing';

const baseUrl = process.env.TEST_DATABASE_URL;
type Actor = { userId: string; email: string };

describe.skipIf(!baseUrl)('M10 integrations and durable execution (TEST_DATABASE_URL)', () => {
  let db: TestDatabase;
  let sql: Sql;
  let owner: Actor;
  let admin: Actor;
  let member: Actor;
  let outsider: Actor;
  let ws: string;
  let seq = 0;
  const key = Buffer.alloc(32, 3);
  const google = new FakeGoogle();
  const runtime = google.runtime(key);
  const handler = () =>
    createApprovalExecutionJobHandler({ sql, gmail: () => runtime, sleep: async () => {} });
  const ctx = { signal: new AbortController().signal, log: () => {} };

  const actor = (u: { id: string; email: string }): Actor => ({ userId: u.id, email: u.email });

  async function newApplication(over: Record<string, unknown> = {}) {
    const n = ++seq;
    const campaign = await createCampaign(
      sql,
      owner,
      ws,
      createCampaignInput.parse({ name: `Campaign ${n}`, targetRole: 'Frontend Developer' }),
    );
    const url = `https://jobs.acme.com/${n}`;
    const [opp] = await sql<{ id: string }[]>`
      insert into public.opportunities (
        workspace_id, campaign_id, title, company, location, description, required_skills,
        application_url, source_url, source_host, source_provider, retrieved_via, verification,
        fetched_at, url_key, fingerprint
      ) values (
        ${ws}, ${campaign.id}, 'Frontend Engineer', 'Acme', 'Lagos', 'React role.', ${['React']},
        ${url}, ${url}, 'jobs.acme.com', 'serper', 'listing_page', 'verified', now(),
        ${`jobs.acme.com/${n}`}, ${`frontend engineer|acme|${n}`}
      ) returning id`;
    const app = await createApplication(sql, (over.by as Actor) ?? owner, ws, campaign.id, {
      opportunityId: opp!.id,
    });
    return { campaignId: campaign.id, appId: app.id };
  }

  const outreachText = (n: number) =>
    `Subject: Frontend Engineer at Acme\n\nDear Ada,\n\nI built the merchant dashboard (${n}).\n\nKind regards,\nAda Obi`;

  async function writeDraft(by: Actor, appId: string, kind: string, text: string) {
    return saveApplicationDocument(sql, by, ws, appId, { kind: kind as never, text });
  }

  async function connect(a: Actor) {
    const { authorizationUrl } = await startGmailConnection(sql, a, ws, runtime);
    const { code, state } = google.consent(authorizationUrl);
    return completeGmailConnection(sql, runtime, { state, code, error: null });
  }

  /** Claim due jobs like the worker does and run the approval.execute ones. */
  async function runJobs(h = handler(), signal = ctx.signal) {
    const jobs = await sql<{ id: string; type: string; lease_token: string }[]>`
      select * from private.claim_background_jobs('test-worker', 20, 60)`;
    const outcomes: string[] = [];
    for (const j of jobs) {
      try {
        await h.handle({ id: j.id, leaseToken: j.lease_token }, { signal, log: () => {} });
        await sql`select private.complete_background_job(${j.id}, ${j.lease_token})`;
        outcomes.push('ok');
      } catch (error) {
        const reason = (error as { reason?: string }).reason ?? 'job_failed';
        await sql`select private.fail_background_job(${j.id}, ${j.lease_token}, ${reason}, 1)`;
        outcomes.push(reason);
      }
    }
    return outcomes;
  }

  const makeDue = () =>
    sql`update public.background_jobs set run_after = now() where status = 'queued'`;

  const execution = async (approvalId: string) =>
    (
      await sql<
        {
          id: string;
          status: string;
          last_error: string | null;
          round: number;
          job_id: string | null;
          message_id_header: string | null;
          provider_message_id: string | null;
          send_token: string | null;
          scheduled_for: Date;
        }[]
      >`select * from public.approval_executions where approval_id = ${approvalId}`
    )[0];

  const approvalRow = async (id: string) =>
    (
      await sql<
        {
          status: string;
          execution_status: string;
          execution_result: Record<string, unknown> | null;
          decision_reason: string;
        }[]
      >`select status, execution_status, execution_result, decision_reason from public.approvals where id = ${id}`
    )[0]!;

  const events = async (appId: string) =>
    (
      await sql<{ kind: string }[]>`
        select kind from public.application_events where application_id = ${appId} order by seq`
    ).map((e) => e.kind);

  beforeAll(async () => {
    db = await createTestDatabase(baseUrl!, 'integrations');
    // This suite covers Ask first and explicit Autopilot; new campaigns start on Autopilot
    // (phase 5), which has its own suite.
    await db.sql`alter table public.campaigns disable trigger campaigns_autopilot_default`;
    sql = db.sql;
    // This suite tests M10 execution with many emails to one company; the phase 4 email
    // guardrails (cap, one per company, no repeats) have their own suite.
    await sql`alter table public.approvals disable trigger approvals_email_guardrails`;
    owner = actor(await insertAuthUser(sql, { email: 'owner@m10.test', displayName: 'Ada' }));
    admin = actor(await insertAuthUser(sql, { email: 'admin@m10.test' }));
    member = actor(await insertAuthUser(sql, { email: 'member@m10.test' }));
    outsider = actor(await insertAuthUser(sql, { email: 'outsider@m10.test' }));
    ws = (await createWorkspace(sql, owner, { name: 'Ada' })).workspaceId;
    await createWorkspace(sql, outsider, { name: 'Other' });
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

  beforeEach(() => {
    google.sendBehaviours.length = 0;
    google.refreshBehaviours.length = 0;
  });

  it('grants: credentials, OAuth states and dead letters are invisible to API roles; worker functions are not granted', async () => {
    for (const table of [
      'integration_credentials',
      'integration_oauth_states',
      'background_job_dead_letters',
    ]) {
      await expect(
        withUserContext(sql, owner, (tx) => tx.unsafe(`select * from public.${table}`)),
      ).rejects.toMatchObject({ code: '42501' });
    }
    for (const table of ['integration_connections', 'approval_executions', 'follow_ups']) {
      for (const stmt of [
        `delete from public.${table}`,
        `update public.${table} set workspace_id = workspace_id`,
      ]) {
        await expect(withUserContext(sql, owner, (tx) => tx.unsafe(stmt))).rejects.toMatchObject({
          code: '42501',
        });
      }
    }
    const rls = await sql<{ relname: string; relrowsecurity: boolean }[]>`
      select relname, relrowsecurity from pg_class
      where relnamespace = 'public'::regnamespace and relname in ${sql([
        'integration_connections',
        'integration_credentials',
        'integration_oauth_states',
        'approval_executions',
        'follow_ups',
        'background_job_dead_letters',
      ])}`;
    expect(rls).toHaveLength(6);
    expect(rls.every((r) => r.relrowsecurity)).toBe(true);
    const privs = await sql<{ fn: string; authenticated: boolean; anon: boolean }[]>`
      select p.proname as fn,
             has_function_privilege('authenticated', p.oid, 'execute') as authenticated,
             has_function_privilege('anon', p.oid, 'execute') as anon
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'private'`;
    const byName = new Map(privs.map((r) => [r.fn, r]));
    for (const granted of [
      'begin_integration_oauth',
      'disconnect_integration',
      'schedule_follow_up',
      'cancel_follow_up',
      'request_application_approval',
    ]) {
      expect(byName.get(granted)?.authenticated, granted).toBe(true);
    }
    for (const workerOnly of [
      'consume_integration_oauth_state',
      'save_integration_connection',
      'integration_credential_for',
      'begin_approval_execution',
      'finish_approval_execution',
      'heartbeat_background_job',
      'recover_background_jobs',
      'enqueue_approval_execution',
      'requeue_approval_execution',
    ]) {
      expect(byName.get(workerOnly)?.authenticated, workerOnly).toBe(false);
    }
    for (const fn of [...byName.keys()].filter((n) =>
      /integration|approval_execution|follow_up|background_job|settle_execution|skip_execution|return_approval/.test(
        n,
      ),
    )) {
      expect(byName.get(fn)?.anon, fn).toBe(false);
    }
  });

  it('connects Gmail with a single-use state and PKCE; the refresh token is stored encrypted and private', async () => {
    expect((await getGmailIntegration(sql, owner, ws, runtime)).status).toBe('not_connected');
    expect((await getGmailIntegration(sql, owner, ws, null)).status).toBe('not_configured');
    await expect(startGmailConnection(sql, owner, ws, null)).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
    });
    await expect(startGmailConnection(sql, outsider, ws, runtime)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });

    const { authorizationUrl } = await startGmailConnection(sql, owner, ws, runtime);
    const { code, state } = google.consent(authorizationUrl);
    // Only the hash of the state is stored.
    const states = await sql<{ state_sha256: string; code_verifier_ciphertext: string }[]>`
      select state_sha256, code_verifier_ciphertext from public.integration_oauth_states`;
    expect(states.some((s) => s.state_sha256 === sha256Hex(state))).toBe(true);
    expect(JSON.stringify(states)).not.toContain(state);
    expect(states.every((s) => s.code_verifier_ciphertext.startsWith('v1.'))).toBe(true);

    // A forged state does nothing.
    expect(
      await completeGmailConnection(sql, runtime, { state: 'x'.repeat(43), code, error: null }),
    ).toEqual({ result: 'error', reason: 'invalid_state' });
    expect(await completeGmailConnection(sql, runtime, { state, code, error: null })).toEqual({
      result: 'connected',
      workspaceId: ws,
    });
    // Replaying the callback does nothing.
    expect(await completeGmailConnection(sql, runtime, { state, code, error: null })).toEqual({
      result: 'error',
      reason: 'invalid_state',
    });

    const view = await getGmailIntegration(sql, owner, ws, runtime);
    expect(view).toMatchObject({ status: 'connected', configured: true });
    expect(view.scopes).toEqual(['https://www.googleapis.com/auth/gmail.send']);
    // Other members never see someone else's connection.
    expect((await getGmailIntegration(sql, member, ws, runtime)).status).toBe('not_connected');
    const visible = await withUserContext(
      sql,
      member,
      (tx) => tx`select id from public.integration_connections`,
    );
    expect(visible).toHaveLength(0);

    const [cred] = await sql<{ refresh_token_ciphertext: string }[]>`
      select k.refresh_token_ciphertext from public.integration_credentials k
      join public.integration_connections c on c.id = k.connection_id
      where c.user_id = ${owner.userId}`;
    const token = [...google.refreshTokens].at(-1)!;
    expect(cred!.refresh_token_ciphertext).not.toContain(token);
    expect(
      new TokenCipher(key).decrypt(
        cred!.refresh_token_ciphertext,
        refreshTokenAad('gmail', ws, owner.userId),
      ),
    ).toBe(token);
    // Bound to its owner: it does not decrypt as another member's token.
    expect(() =>
      new TokenCipher(key).decrypt(
        cred!.refresh_token_ciphertext,
        refreshTokenAad('gmail', ws, member.userId),
      ),
    ).toThrow();
  });

  it('refuses expired states and declined consent, and rate limits connection attempts', async () => {
    const started = await startGmailConnection(sql, admin, ws, runtime);
    const consent = google.consent(started.authorizationUrl);
    await sql`update public.integration_oauth_states set expires_at = now() - interval '1 second'
      where state_sha256 = ${sha256Hex(consent.state)}`;
    expect(await completeGmailConnection(sql, runtime, { ...consent, error: null })).toEqual({
      result: 'error',
      reason: 'invalid_state',
    });
    const declined = google.consent(
      (await startGmailConnection(sql, admin, ws, runtime)).authorizationUrl,
    );
    expect(
      await completeGmailConnection(sql, runtime, {
        state: declined.state,
        code: null,
        error: 'access_denied',
      }),
    ).toEqual({ result: 'error', reason: 'access_denied' });
    expect(await completeGmailConnection(sql, null, { ...declined, error: null })).toEqual({
      result: 'error',
      reason: 'not_configured',
    });
    for (let i = 0; i < 8; i++) await startGmailConnection(sql, admin, ws, runtime);
    await expect(startGmailConnection(sql, admin, ws, runtime)).rejects.toMatchObject({
      code: 'RATE_LIMITED',
    });
    await sql`delete from public.integration_oauth_states where user_id = ${admin.userId}`;
  });

  it('ask first: sends exactly the approved email once, after a person approves', async () => {
    const { appId } = await newApplication();
    await writeDraft(owner, appId, 'outreach_message', outreachText(1));
    const pending = await requestApproval(sql, owner, ws, appId, {
      actionType: 'send_email',
      destination: 'Recruiter@Acme.com',
    });
    expect(pending.status).toBe('pending');
    expect(await execution(pending.id)).toBeUndefined();
    expect(await runJobs()).toEqual([]);

    await decideApproval(sql, admin, ws, pending.id, { decision: 'approve' });
    const queued = await execution(pending.id);
    expect(queued).toMatchObject({ status: 'queued', round: 1 });
    expect(queued!.job_id).not.toBeNull();
    const [job] = await sql<{ idempotency_key: string; type: string; max_attempts: number }[]>`
      select idempotency_key, type, max_attempts from public.background_jobs where id = ${queued!.job_id}`;
    expect(job).toEqual({
      idempotency_key: `approval.execute:${pending.id}:1`,
      type: 'approval.execute',
      max_attempts: 5,
    });

    const before = google.sent.length;
    expect(await runJobs()).toEqual(['ok']);
    expect(google.sent.length).toBe(before + 1);
    const email = google.sent.at(-1)!;
    expect(email.headers.to).toBe('Recruiter@Acme.com');
    expect(email.headers.subject).toBe('Frontend Engineer at Acme');
    // Exactly the approved text, then ZUILT's opt-out line (phase 4).
    expect(email.text).toBe(
      `${outreachText(1).replace(/^Subject: .*\n\n/, '')}\n\n--\n${OPT_OUT_LINE}`,
    );
    expect(email.headers['message-id']).toBe(`<zuilt.${queued!.id}@zuilt.app>`);

    const done = await execution(pending.id);
    expect(done).toMatchObject({
      status: 'sent',
      provider_message_id: `msg-${google.sent.length}`,
    });
    const approval = await approvalRow(pending.id);
    expect(approval).toMatchObject({ status: 'approved', execution_status: 'succeeded' });
    expect(approval.execution_result).toMatchObject({ provider: 'gmail', outcome: 'sent' });
    expect(await events(appId)).toEqual(
      expect.arrayContaining(['approval.approved', 'email.sending', 'email.sent']),
    );
    const detail = await getApplication(sql, owner, ws, appId, { emailSending: true });
    expect(detail.approvals[0]!.execution).toMatchObject({ status: 'sent', provider: 'gmail' });
    expect(detail.capabilities.emailSending).toBe(true);

    // Idempotent: running again, re-enqueueing or a duplicate job never sends twice.
    const calls = google.sendCalls;
    expect(await runJobs()).toEqual([]);
    await sql`select private.enqueue_approval_execution(${pending.id})`;
    await sql`
      insert into public.background_jobs (workspace_id, type, payload, idempotency_key)
      values (${ws}, 'approval.execute', ${sql.json({ approvalId: pending.id })}, 'duplicate-test-1')`;
    expect(await runJobs()).toEqual(['ok']);
    expect(google.sendCalls).toBe(calls);
    expect((await execution(pending.id))!.status).toBe('sent');
  });

  it('re-checks the approval at send time: superseded drafts and changed hashes are never sent', async () => {
    const { appId } = await newApplication();
    await writeDraft(owner, appId, 'outreach_message', outreachText(2));
    const a = await requestApproval(sql, owner, ws, appId, {
      actionType: 'send_email',
      destination: 'hr@acme.com',
    });
    await decideApproval(sql, owner, ws, a.id, { decision: 'approve' });
    expect((await execution(a.id))!.status).toBe('queued');
    // A new version of the draft supersedes the approval: the queued send is cancelled.
    await writeDraft(owner, appId, 'outreach_message', `${outreachText(2)}\nP.S. edited`);
    expect((await approvalRow(a.id)).status).toBe('superseded');
    expect((await execution(a.id))!.status).toBe('cancelled');
    const calls = google.sendCalls;
    await runJobs();
    expect(google.sendCalls).toBe(calls);

    // Approved content whose hash no longer matches (defence in depth) is skipped.
    const b = await requestApproval(sql, owner, ws, appId, {
      actionType: 'send_email',
      destination: 'hr@acme.com',
    });
    await decideApproval(sql, owner, ws, b.id, { decision: 'approve' });
    await sql`update public.approvals set payload_sha256 = ${'0'.repeat(64)} where id = ${b.id}`;
    expect(await runJobs()).toEqual(['ok']);
    expect(google.sendCalls).toBe(calls);
    expect(await execution(b.id)).toMatchObject({
      status: 'skipped',
      last_error: 'content_changed',
    });
    expect(await approvalRow(b.id)).toMatchObject({ execution_status: 'skipped' });
  });

  it('Autopilot: sends without asking, but returns to a person when Autopilot is switched off or its owner/admin is demoted', async () => {
    const { appId, campaignId } = await newApplication();
    await setCampaignAutomation(
      sql,
      admin,
      ws,
      campaignId,
      automationInput.parse({ mode: 'full' }),
    );
    await writeDraft(owner, appId, 'outreach_message', outreachText(3));
    const auto = await requestApproval(sql, owner, ws, appId, {
      actionType: 'send_email',
      destination: 'talent@acme.com',
    });
    expect(auto).toMatchObject({ status: 'approved', authorizationKind: 'automation_full' });
    expect((await execution(auto.id))!.status).toBe('queued');

    // Switched to "Ask first" before the worker got to it: nothing is sent.
    await setCampaignAutomation(
      sql,
      owner,
      ws,
      campaignId,
      automationInput.parse({ mode: 'approval_required' }),
    );
    const calls = google.sendCalls;
    expect(await runJobs()).toEqual(['ok']);
    expect(google.sendCalls).toBe(calls);
    expect(await approvalRow(auto.id)).toMatchObject({
      status: 'pending',
      execution_status: 'not_started',
      decision_reason: 'automation_revoked',
    });
    expect(await events(appId)).toContain('approval.returned_to_person');
    // A person approves: queued again (round 2) and sent once.
    await decideApproval(sql, owner, ws, auto.id, { decision: 'approve' });
    expect(await execution(auto.id)).toMatchObject({ status: 'queued', round: 2 });
    expect(await runJobs()).toEqual(['ok']);
    expect(google.sendCalls).toBe(calls + 1);
    expect((await execution(auto.id))!.status).toBe('sent');

    // The admin who enabled Autopilot loses the role before sending.
    const second = await newApplication();
    await setCampaignAutomation(
      sql,
      admin,
      ws,
      second.campaignId,
      automationInput.parse({ mode: 'full' }),
    );
    await writeDraft(owner, second.appId, 'outreach_message', outreachText(4));
    const auto2 = await requestApproval(sql, owner, ws, second.appId, {
      actionType: 'send_email',
      destination: 'talent@acme.com',
    });
    await changeMemberRole(sql, owner, ws, admin.userId, { role: 'member' });
    await runJobs();
    expect(google.sendCalls).toBe(calls + 1);
    expect(await approvalRow(auto2.id)).toMatchObject({
      status: 'pending',
      decision_reason: 'automation_setter_not_authorized',
    });
    await changeMemberRole(sql, owner, ws, admin.userId, { role: 'admin' });
  });

  it('waits for the sender to connect Gmail, then sends from their account', async () => {
    const { appId } = await newApplication({ by: member });
    await writeDraft(member, appId, 'outreach_message', outreachText(5));
    const a = await requestApproval(sql, member, ws, appId, {
      actionType: 'send_email',
      destination: 'lead@acme.com',
    });
    await decideApproval(sql, owner, ws, a.id, { decision: 'approve' });
    const calls = google.sendCalls;
    expect(await runJobs()).toEqual(['ok']);
    expect(google.sendCalls).toBe(calls);
    expect(await execution(a.id)).toMatchObject({
      status: 'waiting_for_connection',
      last_error: 'gmail_not_connected',
    });
    expect(await approvalRow(a.id)).toMatchObject({ execution_status: 'not_started' });
    // The approval stays open: no duplicate can be requested meanwhile.
    await expect(
      requestApproval(sql, member, ws, appId, {
        actionType: 'send_email',
        destination: 'lead@acme.com',
      }),
    ).rejects.toMatchObject({ details: { reason: 'approval_exists' } });

    await connect(member);
    expect(await execution(a.id)).toMatchObject({ status: 'queued', round: 2 });
    expect(await runJobs()).toEqual(['ok']);
    expect(google.sendCalls).toBe(calls + 1);
    expect((await execution(a.id))!.status).toBe('sent');
  });

  it('retries only what Gmail did not send, with backoff, then dead-letters it', async () => {
    const { appId } = await newApplication();
    await writeDraft(owner, appId, 'outreach_message', outreachText(6));
    const a = await requestApproval(sql, owner, ws, appId, {
      actionType: 'send_email',
      destination: 'a@acme.com',
    });
    await decideApproval(sql, owner, ws, a.id, { decision: 'approve' });

    google.sendBehaviours.push({ kind: 'status', status: 429 });
    expect(await runJobs()).toEqual(['gmail_rate_limited']);
    expect(await execution(a.id)).toMatchObject({
      status: 'queued',
      last_error: 'gmail_rate_limited',
    });
    expect(await approvalRow(a.id)).toMatchObject({ execution_status: 'not_started' });
    const [job] = await sql<{ status: string; attempts: number; run_after: Date }[]>`
      select status, attempts, run_after from public.background_jobs
      where id = ${(await execution(a.id))!.job_id}`;
    expect(job).toMatchObject({ status: 'queued', attempts: 1 });
    expect(job!.run_after.getTime()).toBeGreaterThan(Date.now() - 1000);
    // Not due yet: nothing is claimed.
    expect(await runJobs()).toEqual([]);
    await makeDue();
    const sentBefore = google.sent.length;
    expect(await runJobs()).toEqual(['ok']);
    expect(google.sent.length).toBe(sentBefore + 1);
    expect((await execution(a.id))!.status).toBe('sent');

    // Every attempt refused: the job gives up, lands in the dead letters, nothing was sent.
    const b = await newApplication();
    await writeDraft(owner, b.appId, 'outreach_message', outreachText(7));
    const ab = await requestApproval(sql, owner, ws, b.appId, {
      actionType: 'send_email',
      destination: 'b@acme.com',
    });
    await decideApproval(sql, owner, ws, ab.id, { decision: 'approve' });
    for (let i = 0; i < 5; i++) {
      google.sendBehaviours.push({
        kind: 'throw',
        error: new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } }),
      });
      await makeDue();
      expect(await runJobs()).toEqual(['gmail_unreachable']);
    }
    expect(await execution(ab.id)).toMatchObject({
      status: 'failed',
      last_error: 'gmail_unreachable',
    });
    expect(await approvalRow(ab.id)).toMatchObject({ execution_status: 'failed' });
    const [dead] = await sql<{ type: string; attempts: number; last_error: string }[]>`
      select type, attempts, last_error from public.background_job_dead_letters
      where job_id = ${(await execution(ab.id))!.job_id}`;
    expect(dead).toEqual({
      type: 'approval.execute',
      attempts: 5,
      last_error: 'gmail_unreachable',
    });
    expect(await events(b.appId)).toContain('email.failed');
  });

  it('never retries a send whose outcome is unknown (server error or timeout)', async () => {
    const { appId } = await newApplication();
    await writeDraft(owner, appId, 'outreach_message', outreachText(8));
    const a = await requestApproval(sql, owner, ws, appId, {
      actionType: 'send_email',
      destination: 'c@acme.com',
    });
    await decideApproval(sql, owner, ws, a.id, { decision: 'approve' });
    google.sendBehaviours.push({ kind: 'status', status: 500 });
    expect(await runJobs()).toEqual(['ok']);
    const calls = google.sendCalls;
    expect(await execution(a.id)).toMatchObject({
      status: 'outcome_unknown',
      last_error: 'gmail_server_error',
    });
    expect(await approvalRow(a.id)).toMatchObject({ execution_status: 'failed' });
    expect((await approvalRow(a.id)).execution_result).toMatchObject({ outcome: 'unknown' });
    await makeDue();
    expect(await runJobs()).toEqual([]);
    expect(google.sendCalls).toBe(calls);
    expect(await events(appId)).toContain('email.outcome_unknown');
  });

  it('restart recovery: a crash mid-send becomes outcome_unknown and is never re-sent; a late success still records', async () => {
    const { appId } = await newApplication();
    await writeDraft(owner, appId, 'outreach_message', outreachText(9));
    const a = await requestApproval(sql, owner, ws, appId, {
      actionType: 'send_email',
      destination: 'd@acme.com',
    });
    await decideApproval(sql, owner, ws, a.id, { decision: 'approve' });
    // Worker 1 claims and starts sending, then "crashes" before recording anything.
    const [job] = await sql<{ id: string; lease_token: string }[]>`
      select * from private.claim_background_jobs('dead-worker', 1, 30)`;
    const [begin] = await sql<{ r: { outcome: string; sendToken: string; executionId: string } }[]>`
      select private.begin_approval_execution(${job!.id}, ${job!.lease_token}) as r`;
    expect(begin!.r.outcome).toBe('send');
    expect((await approvalRow(a.id)).execution_status).toBe('in_progress');
    // While in progress the approval cannot be cancelled, duplicated or superseded.
    await expect(cancelApproval(sql, owner, ws, a.id)).rejects.toMatchObject({
      details: { reason: 'approval_closed' },
    });
    await expect(
      requestApproval(sql, owner, ws, appId, {
        actionType: 'send_email',
        destination: 'd@acme.com',
      }),
    ).rejects.toMatchObject({ details: { reason: 'approval_exists' } });
    await writeDraft(owner, appId, 'outreach_message', `${outreachText(9)} v2`);
    expect((await approvalRow(a.id)).status).toBe('approved');

    // A live lease is left alone by recovery…
    let report = (
      await sql<{ r: Record<string, number> }[]>`select private.recover_background_jobs('w2') as r`
    )[0]!.r;
    expect(report.sendsMarkedUnknown).toBe(0);
    // …an expired one is recovered: the send is marked unknown, the job goes back to the queue.
    await sql`update public.background_jobs set locked_until = now() - interval '1 second' where id = ${job!.id}`;
    report = (
      await sql<{ r: Record<string, number> }[]>`select private.recover_background_jobs('w2') as r`
    )[0]!.r;
    expect(report).toMatchObject({ sendsMarkedUnknown: 1, requeued: 1 });
    expect(await execution(a.id)).toMatchObject({
      status: 'outcome_unknown',
      last_error: 'interrupted_while_sending',
    });
    const calls = google.sendCalls;
    expect(await runJobs()).toEqual(['ok']);
    expect(google.sendCalls).toBe(calls);

    // The crashed attempt's own (late) success record is still accepted under its token.
    const [late] = await sql<{ r: string }[]>`
      select private.finish_approval_execution(${begin!.r.executionId}, ${begin!.r.sendToken},
        'sent', 'msg-late', 'thread-late', null) as r`;
    expect(late!.r).toBe('sent');
    expect(await approvalRow(a.id)).toMatchObject({ execution_status: 'succeeded' });
    expect((await approvalRow(a.id)).execution_result).toMatchObject({
      recoveredFromUnknown: true,
    });
    // A forged token records nothing.
    const [forged] = await sql<{ r: string }[]>`
      select private.finish_approval_execution(${begin!.r.executionId}, gen_random_uuid(),
        'failed', null, null, 'x') as r`;
    expect(forged!.r).toBe('stale');

    // Without a recovery run, the re-claimed job itself refuses to send again.
    const b = await newApplication();
    await writeDraft(owner, b.appId, 'outreach_message', outreachText(10));
    const ab = await requestApproval(sql, owner, ws, b.appId, {
      actionType: 'send_email',
      destination: 'e@acme.com',
    });
    await decideApproval(sql, owner, ws, ab.id, { decision: 'approve' });
    const [job2] = await sql<{ id: string; lease_token: string }[]>`
      select * from private.claim_background_jobs('dead-worker', 1, 30)`;
    await sql`select private.begin_approval_execution(${job2!.id}, ${job2!.lease_token})`;
    await sql`update public.background_jobs set locked_until = now() - interval '1 second' where id = ${job2!.id}`;
    expect(await runJobs()).toEqual(['ok']);
    expect(google.sendCalls).toBe(calls);
    expect((await execution(ab.id))!.status).toBe('outcome_unknown');
  });

  it('a lost lease before sending sends nothing; heartbeats extend only a live lease', async () => {
    const { appId } = await newApplication();
    await writeDraft(owner, appId, 'outreach_message', outreachText(11));
    const a = await requestApproval(sql, owner, ws, appId, {
      actionType: 'send_email',
      destination: 'f@acme.com',
    });
    await decideApproval(sql, owner, ws, a.id, { decision: 'approve' });
    const aborted = new AbortController();
    aborted.abort();
    const calls = google.sendCalls;
    expect(await runJobs(handler(), aborted.signal)).toEqual(['lease_lost']);
    expect(google.sendCalls).toBe(calls);
    expect(await execution(a.id)).toMatchObject({ status: 'queued' });
    expect(await approvalRow(a.id)).toMatchObject({ execution_status: 'not_started' });

    await makeDue();
    const [job] = await sql<{ id: string; lease_token: string }[]>`
      select * from private.claim_background_jobs('hb', 1, 30)`;
    const ok = await sql<
      { ok: boolean }[]
    >`select private.heartbeat_background_job(${job!.id}, ${job!.lease_token}, 120) as ok`;
    expect(ok[0]!.ok).toBe(true);
    const [lease] = await sql<{ secs: number }[]>`
      select extract(epoch from locked_until - now())::int as secs from public.background_jobs where id = ${job!.id}`;
    expect(lease!.secs).toBeGreaterThan(100);
    const wrong = await sql<
      { ok: boolean }[]
    >`select private.heartbeat_background_job(${job!.id}, gen_random_uuid(), 120) as ok`;
    expect(wrong[0]!.ok).toBe(false);
    await h_complete(job!);
  });

  async function h_complete(job: { id: string; lease_token: string }) {
    await handler().handle({ id: job.id, leaseToken: job.lease_token }, ctx);
    await sql`select private.complete_background_job(${job.id}, ${job.lease_token})`;
  }

  it('reconnect: a revoked grant waits for the member to reconnect; disconnect revokes at Google', async () => {
    const { appId } = await newApplication({ by: member });
    await writeDraft(member, appId, 'outreach_message', outreachText(12));
    const a = await requestApproval(sql, member, ws, appId, {
      actionType: 'send_email',
      destination: 'g@acme.com',
    });
    await decideApproval(sql, owner, ws, a.id, { decision: 'approve' });
    // The member revoked ZUILT in their Google account.
    google.refreshTokens.clear();
    const calls = google.sendCalls;
    expect(await runJobs()).toEqual(['ok']);
    expect(google.sendCalls).toBe(calls);
    expect(await execution(a.id)).toMatchObject({
      status: 'waiting_for_connection',
      last_error: 'gmail_reconnect_required',
    });
    expect((await getGmailIntegration(sql, member, ws, runtime)).status).toBe('reconnect_required');
    await connect(member);
    expect(await runJobs()).toEqual(['ok']);
    expect(google.sendCalls).toBe(calls + 1);
    // The owner's grant was in the same fake account store: reconnect it for later tests.
    await connect(owner);

    const token = [...google.refreshTokens].at(-2)!;
    const result = await disconnectGmail(sql, member, ws, runtime);
    expect(result.revoke).toBe('revoked');
    expect(google.revoked).toContain(token);
    expect(result.gmail.status).toBe('not_connected');
    const creds = await sql`
      select 1 from public.integration_credentials k join public.integration_connections c on c.id = k.connection_id
      where c.user_id = ${member.userId}`;
    expect(creds).toHaveLength(0);
    const [audit] = await sql<{ metadata: Record<string, unknown> }[]>`
      select metadata from public.audit_logs where action = 'integration.disconnected' order by id desc limit 1`;
    expect(audit!.metadata).toMatchObject({ provider: 'gmail', revokeStatus: 'revoked' });
    // Disconnecting again is harmless.
    expect((await disconnectGmail(sql, member, ws, runtime)).revoke).toBe('not_attempted');
  });

  it('follow-ups: scheduled, approved, sent on time in the same thread; cancellable until sending', async () => {
    const { appId, campaignId } = await newApplication();
    await writeDraft(owner, appId, 'outreach_message', outreachText(13));
    const first = await requestApproval(sql, owner, ws, appId, {
      actionType: 'send_email',
      destination: 'h@acme.com',
    });
    await decideApproval(sql, owner, ws, first.id, { decision: 'approve' });
    await runJobs();
    const firstExec = await execution(first.id);
    expect(firstExec!.status).toBe('sent');
    await setApplicationStage(sql, owner, ws, appId, { stage: 'applied' });

    await expect(
      scheduleFollowUp(sql, owner, ws, appId, {
        recipient: 'h@acme.com',
        scheduledFor: new Date(Date.now() + 86_400_000).toISOString(),
      }),
    ).rejects.toMatchObject({ details: { reason: 'document_missing' } });
    await writeDraft(owner, appId, 'follow_up_message', 'Hello again,\n\nJust checking in.\n\nAda');
    await expect(
      scheduleFollowUp(sql, owner, ws, appId, {
        recipient: 'h@acme.com',
        scheduledFor: new Date(Date.now() + 200 * 86_400_000).toISOString(),
      }),
    ).rejects.toMatchObject({ details: { reason: 'invalid_follow_up' } });
    const when = new Date(Date.now() + 3 * 86_400_000);
    const follow = await scheduleFollowUp(sql, owner, ws, appId, {
      recipient: 'H@Acme.com',
      scheduledFor: when.toISOString(),
    });
    expect(follow).toMatchObject({
      status: 'awaiting_approval',
      recipient: 'h@acme.com',
      canCancel: true,
    });
    expect(await execution(follow.approvalId!)).toBeUndefined();
    await decideApproval(sql, owner, ws, follow.approvalId!, { decision: 'approve' });
    const queued = await execution(follow.approvalId!);
    expect(queued!.scheduled_for.getTime()).toBe(when.getTime());
    expect((await getApplication(sql, owner, ws, appId)).followUps[0]).toMatchObject({
      status: 'scheduled',
    });
    // Not before the scheduled time.
    expect(await runJobs()).toEqual([]);
    await makeDue();
    expect(await runJobs()).toEqual(['ok']);
    const email = google.sent.at(-1)!;
    expect(email.headers['in-reply-to']).toBe(firstExec!.message_id_header);
    expect(email.threadId).not.toBeNull();
    expect(email.headers.subject).toBe('Following up on my application: Frontend Engineer at Acme');
    expect((await getApplication(sql, owner, ws, appId)).followUps[0]).toMatchObject({
      status: 'sent',
      canCancel: false,
    });

    // Autopilot schedules without asking; cancelling stops it; members cannot cancel others'.
    await setCampaignAutomation(
      sql,
      owner,
      ws,
      campaignId,
      automationInput.parse({ mode: 'full' }),
    );
    const auto = await scheduleFollowUp(sql, owner, ws, appId, {
      recipient: 'h@acme.com',
      scheduledFor: new Date(Date.now() + 7 * 86_400_000).toISOString(),
    });
    expect(auto.status).toBe('scheduled');
    expect((await execution(auto.approvalId!))!.status).toBe('queued');
    await expect(cancelFollowUp(sql, member, ws, auto.id)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await expect(cancelFollowUp(sql, outsider, ws, auto.id)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    const cancelled = await cancelFollowUp(sql, owner, ws, auto.id);
    expect(cancelled.status).toBe('cancelled');
    expect((await execution(auto.approvalId!))!.status).toBe('cancelled');
    const [job] = await sql<{ status: string }[]>`
      select status from public.background_jobs where id = ${(await execution(auto.approvalId!))!.job_id}`;
    expect(job!.status).toBe('cancelled');
    await expect(cancelFollowUp(sql, owner, ws, auto.id)).rejects.toMatchObject({
      details: { reason: 'follow_up_closed' },
    });
  });

  it('emails an application to an address and marks it applied via ZUILT', async () => {
    const { appId } = await newApplication();
    await writeDraft(
      owner,
      appId,
      'cover_letter',
      'Dear hiring team,\n\nI would like to apply.\n\nAda Obi',
    );
    await expect(
      requestApproval(sql, owner, ws, appId, {
        actionType: 'submit_application',
        destination: 'not an address',
      }),
    ).rejects.toMatchObject({ details: { reason: 'invalid_destination' } });
    const a = await requestApproval(sql, owner, ws, appId, {
      actionType: 'submit_application',
      destination: 'jobs@acme.com',
    });
    await decideApproval(sql, owner, ws, a.id, { decision: 'approve' });
    expect(await runJobs()).toEqual(['ok']);
    const email = google.sent.at(-1)!;
    expect(email.headers.subject).toBe('Application: Frontend Engineer at Acme');
    expect(email.text).toBe('Dear hiring team,\n\nI would like to apply.\n\nAda Obi');
    const detail = await getApplication(sql, owner, ws, appId);
    expect(detail.application).toMatchObject({ stage: 'applied', appliedVia: 'zuilt' });
    expect(await events(appId)).toContain('application.submitted');

    // An application submitted at a link is not something ZUILT sends: no execution.
    const other = await newApplication();
    await writeDraft(owner, other.appId, 'cover_letter', 'Letter');
    const link = await requestApproval(sql, owner, ws, other.appId, {
      actionType: 'submit_application',
    });
    await decideApproval(sql, owner, ws, link.id, { decision: 'approve' });
    expect(await execution(link.id)).toBeUndefined();
  });

  it('without a Gmail configuration nothing is started and the job eventually records not sent', async () => {
    const { appId } = await newApplication();
    await writeDraft(owner, appId, 'outreach_message', outreachText(14));
    const a = await requestApproval(sql, owner, ws, appId, {
      actionType: 'send_email',
      destination: 'i@acme.com',
    });
    await decideApproval(sql, owner, ws, a.id, { decision: 'approve' });
    const unconfigured = createApprovalExecutionJobHandler({ sql, gmail: () => null });
    for (let i = 0; i < 5; i++) {
      await makeDue();
      expect(await runJobs(unconfigured)).toEqual(['gmail_not_configured']);
    }
    expect(await execution(a.id)).toMatchObject({
      status: 'failed',
      last_error: 'gmail_not_configured',
    });
  });
});
