/**
 * M7 database integration tests against a real Postgres (TEST_DATABASE_URL, a
 * THROWAWAY server; the suite creates and drops its own database). The AI provider is
 * a TEST-ONLY scripted stand-in. Covers grants and RLS for the orchestration tables,
 * specialist selection and plan recording, background execution through the Postgres
 * queue (claimed with the same SQL functions the worker uses), failure isolation,
 * retries, lease recovery, access revocation and Activity privacy.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TestOnlyScriptedAiProvider } from '@zuilt/ai/testing';
import { createCampaign, createCampaignInput, setCampaignCvs } from '@zuilt/campaigns';
import { withUserContext, type Sql } from '@zuilt/db';
import { createTestDatabase, insertAuthUser, type TestDatabase } from '@zuilt/db/testing';
import {
  completeCvUpload,
  startCvUpload,
  UnconfiguredPortfolioAdapter,
  type IdentityDeps,
} from '@zuilt/identity';
import {
  buildTestPdf,
  TestOnlyMemoryStorage,
  TestOnlyStubAiProvider,
} from '@zuilt/identity/testing';
import {
  acceptInvitation,
  createInvitation,
  createWorkspace,
  removeMember,
} from '@zuilt/workspaces';
import { sendAgentMessage } from './engine';
import { createSpecialistJobHandler, jobFailureReason } from './orchestration';
import {
  createConversation,
  deleteConversation,
  getConversationDetail,
  listAgentExecutions,
} from './service';
import { listCampaignOpportunities } from '@zuilt/opportunities';
import {
  NO_PAGES,
  simulatedResult,
  TestOnlySimulatedSearchProvider,
} from '@zuilt/opportunities/testing';
import {
  createSpecialistRunners,
  SPECIALIST_RUNNERS,
  type SpecialistRunner,
} from './specialist-runners';

const baseUrl = process.env.TEST_DATABASE_URL;
type Actor = { userId: string; email: string };

const turn = (over: Record<string, unknown> = {}) => ({
  reply: 'Noted. Searching for jobs is not available yet.',
  objective: 'Find frontend jobs',
  intent: 'request_task',
  missingInformation: [],
  clarificationQuestions: [],
  proposedContext: [],
  references: [],
  ...over,
});

interface Claimed {
  id: string;
  type: string;
  payload: unknown;
  attempt: number;
  idempotency_key: string;
  lease_token: string;
}

describe.skipIf(!baseUrl)('agent orchestration (TEST_DATABASE_URL)', () => {
  let db: TestDatabase;
  let sql: Sql;
  let owner: Actor;
  let member: Actor;
  let outsider: Actor;
  let ws: string;
  let storage: TestOnlyMemoryStorage;
  let seq = 0;

  const actor = (u: { id: string; email: string }): Actor => ({ userId: u.id, email: u.email });
  const ai = () =>
    new TestOnlyScriptedAiProvider((req) => (req.tools ? { text: '' } : { data: turn() }));
  const idDeps = (a: Actor): IdentityDeps => ({
    sql,
    actor: a,
    storage,
    ai: new TestOnlyStubAiProvider(() => ({})),
    portfolio: { adapter: new UnconfiguredPortfolioAdapter() },
  });
  const newCampaign = (a: Actor) =>
    createCampaign(
      sql,
      a,
      ws,
      createCampaignInput.parse({ name: `Campaign ${++seq}`, targetRole: 'Frontend Developer' }),
    );

  /** Claim with the worker's SQL, run the handler, report like PostgresJobSource does. */
  async function drain(
    runners?: Partial<Record<string, SpecialistRunner>>,
    opts: { worker?: string; limit?: number } = {},
  ) {
    const handler = createSpecialistJobHandler({
      sql,
      runners: { ...SPECIALIST_RUNNERS, ...runners },
    });
    const jobs = await sql<Claimed[]>`
      select * from private.claim_background_jobs(${opts.worker ?? 'test-worker'}, ${opts.limit ?? 20}, 60)`;
    const outcomes: string[] = [];
    for (const job of jobs) {
      const claimed = {
        id: job.id,
        type: job.type,
        payload: job.payload,
        attempt: job.attempt,
        leaseToken: job.lease_token,
      };
      try {
        await handler.handle(claimed, { signal: new AbortController().signal, log: () => {} });
        await sql`select private.complete_background_job(${job.id}, ${job.lease_token})`;
        outcomes.push('ok');
      } catch (error) {
        const [r] = await sql<{ s: string }[]>`
          select private.fail_background_job(${job.id}, ${job.lease_token}, ${jobFailureReason(error)}, 1) as s`;
        outcomes.push(`fail:${r!.s}`);
      }
    }
    return { jobs, outcomes };
  }

  /** Make retried jobs runnable now (tests do not wait for the backoff). */
  const expireBackoff = () =>
    sql`update public.background_jobs set run_after = now() where status = 'queued'`;

  async function ask(a: Actor, content: string, campaignId?: string) {
    // These tests are about orchestration, not the M6 per-minute AI limit.
    await sql`update public.ai_usage_events set created_at = now() - interval '2 minutes'`;
    const conv = await createConversation(sql, a, ws, campaignId ? { campaignId } : {});
    const provider = ai();
    await sendAgentMessage({ sql, actor: a, ai: provider }, ws, conv.id, content);
    const [execution] = await listAgentExecutions(sql, a, ws, { limit: 1 });
    return { conv, execution: execution!, provider };
  }

  beforeAll(async () => {
    db = await createTestDatabase(baseUrl!, 'orchestration');
    sql = db.sql;
    storage = new TestOnlyMemoryStorage();
    owner = actor(await insertAuthUser(sql, { email: 'owner@a7.test' }));
    member = actor(await insertAuthUser(sql, { email: 'member@a7.test' }));
    outsider = actor(await insertAuthUser(sql, { email: 'outsider@a7.test' }));
    ws = (await createWorkspace(sql, owner, { name: 'Ada' })).workspaceId;
    await createWorkspace(sql, outsider, { name: 'Other' });
    const inv = await createInvitation(sql, owner, ws, { email: member.email, role: 'member' });
    await acceptInvitation(sql, member, { token: inv.token });
  }, 60_000);

  afterAll(async () => {
    await db?.drop();
  });

  it('grants: Activity is read-only for members, the queue is invisible, worker functions are not granted', async () => {
    for (const table of ['agent_executions', 'agent_execution_steps', 'background_jobs']) {
      for (const stmt of [
        `delete from public.${table}`,
        `update public.${table} set workspace_id = workspace_id`,
      ]) {
        await expect(withUserContext(sql, owner, (tx) => tx.unsafe(stmt))).rejects.toMatchObject({
          code: '42501',
        });
      }
    }
    await expect(
      withUserContext(sql, owner, (tx) => tx`select id from public.background_jobs`),
    ).rejects.toMatchObject({ code: '42501' });
    const privs = await sql<{ fn: string; anon: boolean; authenticated: boolean }[]>`
      select p.oid::regprocedure::text as fn,
             has_function_privilege('anon', p.oid, 'execute') as anon,
             has_function_privilege('authenticated', p.oid, 'execute') as authenticated
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'private'`;
    const byName = new Map(privs.map((r) => [r.fn.split('(')[0], r]));
    expect(byName.get('private.record_agent_execution')).toMatchObject({
      anon: false,
      authenticated: true,
    });
    for (const internal of [
      'claim_background_jobs',
      'complete_background_job',
      'fail_background_job',
      'record_agent_step_result',
      'settle_agent_execution',
      'close_agent_step_for_job',
    ]) {
      expect(byName.get(`private.${internal}`), internal).toMatchObject({
        anon: false,
        authenticated: false,
      });
    }
    const rls = await sql<{ relname: string; relrowsecurity: boolean }[]>`
      select relname, relrowsecurity from pg_class
      where relnamespace = 'public'::regnamespace
        and relname in ('agent_executions', 'agent_execution_steps', 'background_jobs')`;
    expect(rls.every((r) => r.relrowsecurity)).toBe(true);
  });

  it('selects only the specialists a request needs and queues only runnable ones', async () => {
    const campaign = await newCampaign(owner);
    const { conv, execution, provider } = await ask(
      owner,
      'Find frontend jobs, match them with my CV and write a cover letter',
      campaign.id,
    );
    expect(execution).toMatchObject({
      status: 'queued',
      conversationId: conv.id,
      campaign: { id: campaign.id },
      objective: 'Find frontend jobs, match them with my CV and write a cover letter',
    });
    expect(execution.steps.map((s) => [s.specialist, s.status])).toEqual([
      ['context', 'queued'],
      ['discovery', 'queued'],
      ['cv_intelligence', 'queued'],
      ['matching', 'queued'],
      ['application', 'unavailable'],
    ]);
    // Unavailable work is said plainly; the model is told not to claim it.
    expect(execution.steps[4]!.summary).toMatch(/not available yet/);
    const plan = provider.requests.at(-1)!.messages.find((m) => m.content.startsWith('WORK PLAN'));
    expect(plan?.content).toMatch(/NOT available in this version: Application/);

    const jobs = await sql<{ status: string; idempotency_key: string; workspace_id: string }[]>`
      select j.status, j.idempotency_key, j.workspace_id from public.background_jobs j
      join public.agent_execution_steps s on s.job_id = j.id where s.execution_id = ${execution.id}`;
    expect(jobs).toHaveLength(4);
    expect(jobs.every((j) => j.status === 'queued' && j.workspace_id === ws)).toBe(true);
    expect(jobs.every((j) => j.idempotency_key.startsWith('agent.specialist:'))).toBe(true);

    // The reply links its plan; the conversation detail carries live status.
    const detail = await getConversationDetail(sql, owner, ws, conv.id);
    const reply = detail.messages.find((m) => m.kind === 'reply')!;
    expect(reply.payload.orchestration).toMatchObject({ executionId: execution.id });
    expect(detail.executions.map((e) => e.id)).toEqual([execution.id]);

    const audit = await sql`
      select 1 from public.audit_logs
      where action = 'agent.execution_planned' and target_id = ${execution.id}`;
    expect(audit).toHaveLength(1);

    // A simple request does not invoke every specialist.
    const simple = await ask(owner, 'How does my campaign look?', campaign.id);
    expect(simple.execution.steps.map((s) => s.specialist)).toEqual(['context']);
    await drain();
  });

  it('runs specialists in the background on real records and reports progress', async () => {
    const bytes = buildTestPdf(['Ada Lovelace']);
    const started = await startCvUpload(idDeps(owner), ws, {
      fileName: 'cv.pdf',
      mimeType: 'application/pdf',
      sizeBytes: bytes.length,
      title: 'Frontend CV',
    });
    storage.put(started.upload.path, bytes);
    await completeCvUpload(idDeps(owner), ws, started.cvId, started.versionId);
    const campaign = await newCampaign(owner);
    await setCampaignCvs(sql, owner, ws, campaign.id, {
      cvIds: [started.cvId],
      primaryCvId: started.cvId,
    });

    const { execution } = await ask(owner, 'Review my CV and portfolio for this', campaign.id);
    expect(execution.steps.map((s) => s.specialist)).toEqual([
      'context',
      'portfolio',
      'cv_intelligence',
    ]);
    const { outcomes } = await drain();
    expect(outcomes).toEqual(['ok', 'ok', 'ok']);

    const [done] = await listAgentExecutions(sql, owner, ws, { limit: 1 });
    expect(done).toMatchObject({ id: execution.id, status: 'completed' });
    expect(done!.completedAt).not.toBeNull();
    const byName = new Map(done!.steps.map((s) => [s.specialist, s]));
    expect(byName.get('context')).toMatchObject({ status: 'completed', attempts: 1 });
    expect(byName.get('context')!.summary).toMatch(/requirement/);
    expect(byName.get('cv_intelligence')!.summary).toMatch(/1 CV selected/);
    expect(byName.get('cv_intelligence')!.summary).toMatch(/Primary: “Frontend CV”/);
    expect(byName.get('cv_intelligence')!.output).toMatchObject({
      scope: 'campaign',
      cvs: [{ id: started.cvId, isPrimary: true }],
    });
    expect(byName.get('portfolio')!.summary).toBe(
      'No portfolio projects are authorised for reuse in this campaign.',
    );
    const audit = await sql<{ action: string }[]>`
      select action from public.audit_logs
      where action in ('agent.specialist_completed', 'agent.execution_finished')
        and (target_id = ${execution.id} or metadata ->> 'executionId' = ${execution.id})`;
    expect(audit.map((a) => a.action).sort()).toEqual([
      'agent.execution_finished',
      'agent.specialist_completed',
      'agent.specialist_completed',
      'agent.specialist_completed',
    ]);
    // Nothing left to claim.
    expect((await drain()).jobs).toHaveLength(0);
  });

  it('a failing specialist is retried, then fails alone; the others complete', async () => {
    const { execution } = await ask(owner, 'Check my CV and my portfolio');
    const boom: SpecialistRunner = async () => {
      throw new Error('portfolio exploded');
    };
    const first = await drain({ portfolio: boom });
    expect(first.outcomes.sort()).toEqual(['fail:queued', 'ok', 'ok']);
    let [now] = await listAgentExecutions(sql, owner, ws, { limit: 1 });
    expect(now!.status).toBe('running');
    expect(now!.steps.find((s) => s.specialist === 'portfolio')).toMatchObject({
      status: 'queued',
      summary: 'Retrying shortly.',
    });
    expect(now!.steps.find((s) => s.specialist === 'cv_intelligence')!.status).toBe('completed');

    await expireBackoff();
    expect((await drain({ portfolio: boom })).outcomes).toEqual(['fail:queued']);
    await expireBackoff();
    expect((await drain({ portfolio: boom })).outcomes).toEqual(['fail:failed']);

    [now] = await listAgentExecutions(sql, owner, ws, { limit: 1 });
    expect(now).toMatchObject({ id: execution.id, status: 'partially_completed' });
    expect(now!.steps.find((s) => s.specialist === 'portfolio')).toMatchObject({
      status: 'failed',
      errorReason: 'job_failed',
      attempts: 3,
    });
    expect(
      now!.steps.filter((s) => s.specialist !== 'portfolio').map((s) => [s.specialist, s.status]),
    ).toEqual([
      ['context', 'completed'],
      ['cv_intelligence', 'completed'],
    ]);
    const [job] = await sql<{ status: string; attempts: number; last_error: string }[]>`
      select j.status, j.attempts, j.last_error from public.background_jobs j
      join public.agent_execution_steps s on s.job_id = j.id
      where s.execution_id = ${execution.id} and s.specialist = 'portfolio'`;
    expect(job).toMatchObject({ status: 'failed', attempts: 3, last_error: 'job_failed' });
  });

  it('a timed-out specialist fails with a timeout reason without blocking others', async () => {
    const { execution } = await ask(owner, 'Look at my CV');
    const handler = createSpecialistJobHandler({
      sql,
      timeoutMs: 20,
      runners: {
        context: async () => ({ summary: 'ok', output: {} }),
        cv_intelligence: () => new Promise(() => {}),
      },
    });
    await sql`update public.background_jobs set max_attempts = 1 where status = 'queued'`;
    const jobs = await sql<Claimed[]>`select * from private.claim_background_jobs('t', 10, 60)`;
    for (const job of jobs) {
      const claimed = { ...job, leaseToken: job.lease_token };
      try {
        await handler.handle(claimed, { signal: new AbortController().signal, log: () => {} });
        await sql`select private.complete_background_job(${job.id}, ${job.lease_token})`;
      } catch (error) {
        await sql`select private.fail_background_job(${job.id}, ${job.lease_token}, ${jobFailureReason(error)}, 1)`;
      }
    }
    const [now] = await listAgentExecutions(sql, owner, ws, { limit: 1 });
    expect(now).toMatchObject({ id: execution.id, status: 'partially_completed' });
    expect(now!.steps.map((s) => [s.specialist, s.status, s.errorReason])).toEqual([
      ['context', 'completed', null],
      ['cv_intelligence', 'failed', 'timeout'],
    ]);
  });

  it('recovers jobs whose worker died (lease expiry) and never writes under a lost lease', async () => {
    const { execution } = await ask(owner, 'Check my CV');
    const crashed = await sql<
      Claimed[]
    >`select * from private.claim_background_jobs('dead', 10, 60)`;
    expect(crashed).toHaveLength(2);
    // Two workers never get the same job.
    expect(await sql`select * from private.claim_background_jobs('other', 10, 60)`).toHaveLength(0);
    await sql`update public.background_jobs set locked_until = now() - interval '1 second'
      where id in ${sql(crashed.map((j) => j.id))}`;
    const { jobs, outcomes } = await drain(undefined, { worker: 'alive' });
    expect(jobs.map((j) => j.attempt)).toEqual([2, 2]);
    expect(outcomes).toEqual(['ok', 'ok']);
    // The dead worker's lease is gone: its late writes are refused.
    const [late] = await sql<{ ok: boolean }[]>`
      select private.complete_background_job(${crashed[0]!.id}, ${crashed[0]!.lease_token}) as ok`;
    expect(late!.ok).toBe(false);
    const [lateResult] = await sql<{ ok: boolean }[]>`
      select private.record_agent_step_result(${crashed[0]!.id}, ${crashed[0]!.lease_token},
        'completed', 'forged', '{}'::jsonb, null) as ok`;
    expect(lateResult!.ok).toBe(false);
    const [now] = await listAgentExecutions(sql, owner, ws, { limit: 1 });
    expect(now).toMatchObject({ id: execution.id, status: 'completed' });
    expect(now!.steps.every((s) => s.summary !== 'forged')).toBe(true);

    // A lease that expires on the last attempt gives the job up and fails only its step.
    const next = await ask(owner, 'Check my CV');
    await sql`update public.background_jobs set max_attempts = 1 where status = 'queued'`;
    const once = await sql<Claimed[]>`select * from private.claim_background_jobs('dead', 10, 60)`;
    await sql`update public.background_jobs set locked_until = now() - interval '1 second'
      where id in ${sql(once.map((j) => j.id))}`;
    expect((await drain()).jobs).toHaveLength(0);
    const [gaveUp] = await listAgentExecutions(sql, owner, ws, { limit: 1 });
    expect(gaveUp).toMatchObject({ id: next.execution.id, status: 'failed' });
    expect(gaveUp!.steps.every((s) => s.errorReason === 'lease_expired')).toBe(true);
  });

  it('a specialist stops when the requester lost access; deleted conversations cancel their jobs', async () => {
    const { execution } = await ask(member, 'Check my CV');
    await removeMember(sql, owner, ws, member.userId);
    const { outcomes } = await drain();
    expect(outcomes).toEqual(['ok', 'ok']);
    const steps = await sql<{ specialist: string; status: string; error_reason: string }[]>`
      select specialist, status, error_reason from public.agent_execution_steps
      where execution_id = ${execution.id} order by position`;
    expect(steps).toEqual([
      { specialist: 'context', status: 'failed', error_reason: 'access_revoked' },
      { specialist: 'cv_intelligence', status: 'failed', error_reason: 'access_revoked' },
    ]);
    const inv = await createInvitation(sql, owner, ws, { email: member.email, role: 'member' });
    await acceptInvitation(sql, member, { token: inv.token });

    const gone = await ask(owner, 'Check my CV');
    await deleteConversation(sql, owner, ws, gone.conv.id);
    expect((await drain()).jobs).toHaveLength(0);
    const jobs = await sql<{ status: string; last_error: string }[]>`
      select status, last_error from public.background_jobs
      where payload ->> 'executionId' = ${gone.execution.id}`;
    expect(jobs).toEqual([
      { status: 'cancelled', last_error: 'target_gone' },
      { status: 'cancelled', last_error: 'target_gone' },
    ]);
  });

  it('Activity is private to the requester; plans are validated in SQL', async () => {
    const mine = await listAgentExecutions(sql, owner, ws);
    expect(mine.length).toBeGreaterThan(0);
    const memberSees = await listAgentExecutions(sql, member, ws);
    expect(memberSees.every((e) => mine.every((m) => m.id !== e.id))).toBe(true);
    const direct = await withUserContext(
      sql,
      member,
      (tx) => tx`select count(*)::int as n from public.agent_execution_steps
        where execution_id = ${mine[0]!.id}`,
    );
    expect(direct[0]!.n).toBe(0);
    await expect(listAgentExecutions(sql, outsider, ws)).rejects.toMatchObject({
      details: { reason: 'workspace_not_found' },
    });

    const conv = await createConversation(sql, owner, ws, {});
    const record = (a: Actor, conversationId: string, specialists: string[], objective = 'Do it') =>
      withUserContext(
        sql,
        a,
        (tx) =>
          tx`select private.record_agent_execution(${conversationId}, ${objective}, ${specialists}::text[])`,
      );
    for (const bad of [[], ['discovery'], ['context', 'context'], ['context', 'hacker']]) {
      await expect(record(owner, conv.id, bad)).rejects.toMatchObject({
        message: 'invalid_execution',
      });
    }
    await expect(record(owner, conv.id, ['context'], ' ')).rejects.toMatchObject({
      message: 'invalid_execution',
    });
    // Only the conversation's owner can record a plan for it.
    await expect(record(member, conv.id, ['context'])).rejects.toMatchObject({
      message: 'conversation_not_found',
    });
    // Only runnable specialists get a job; unavailable ones are recorded, never queued.
    const before = await sql`select count(*)::int as n from public.background_jobs`;
    await record(owner, conv.id, ['context', 'application']);
    const after = await sql`select count(*)::int as n from public.background_jobs`;
    expect(after[0]!.n - before[0]!.n).toBe(1);
  });

  it('M8: discovery, research and matching run as specialists on search results', async () => {
    await sql`update public.opportunity_discovery_runs set created_at = now() - interval '2 days'`;
    const campaign = await newCampaign(owner);
    const search = new TestOnlySimulatedSearchProvider((q) =>
      q.includes('company about')
        ? [
            simulatedResult({
              url: 'https://news.example.org/acme-funding',
              title: 'Acme raises funding',
              snippet: 'Acme builds payment tools.',
            }),
          ]
        : [simulatedResult({ url: 'https://jobs.acme.com/1' })],
    );
    const runners = createSpecialistRunners({ search, pages: NO_PAGES, limits: { hostGapMs: 0 } });
    const stepOf = async (executionId: string, name: string) => {
      const all = await listAgentExecutions(sql, owner, ws, { limit: 20 });
      return all.find((e) => e.id === executionId)!.steps.find((s) => s.specialist === name)!;
    };

    await drain(); // nothing left over from earlier tests
    const found = await ask(owner, 'Find frontend jobs', campaign.id);
    expect(found.execution.steps.map((s) => s.specialist)).toEqual(['context', 'discovery']);
    expect((await drain(runners)).outcomes).toEqual(['ok', 'ok']);
    const discovery = await stepOf(found.execution.id, 'discovery');
    expect(discovery).toMatchObject({ status: 'completed' });
    expect(discovery.summary).toMatch(/1 new opportunity/);
    expect(discovery.summary).toMatch(/search results only/);
    const list = await listCampaignOpportunities(sql, owner, ws, campaign.id);
    expect(list.latestRun).toMatchObject({ trigger: 'agent', status: 'completed' });
    expect(list.opportunities.map((o) => [o.company, o.sourceUrl])).toEqual([
      ['Acme', 'https://jobs.acme.com/1'],
    ]);
    expect(list.opportunities[0]!.match).not.toBeNull();

    const researched = await ask(owner, 'Research the employer', campaign.id);
    expect(researched.execution.steps.map((s) => s.specialist)).toEqual(['context', 'research']);
    await drain(runners);
    expect((await stepOf(researched.execution.id, 'research')).summary).toMatch(
      /Researched 1 company: Acme/,
    );
    const research = (await listCampaignOpportunities(sql, member, ws, campaign.id)).research;
    expect(research).toMatchObject([
      {
        companyKey: 'acme',
        notes: [{ url: 'https://news.example.org/acme-funding', title: 'Acme raises funding' }],
      },
    ]);

    const matched = await ask(owner, 'Which are a good fit for me?', campaign.id);
    expect(matched.execution.steps.map((s) => s.specialist)).toEqual(['context', 'matching']);
    await drain(runners);
    expect((await stepOf(matched.execution.id, 'matching')).summary).toMatch(
      /Re-scored 1 opportunity/,
    );

    // Outside a campaign there is no target to search for: said plainly, nothing run.
    const loose = await ask(owner, 'Find jobs for me');
    await drain(runners);
    expect((await stepOf(loose.execution.id, 'discovery')).summary).toMatch(
      /works inside a campaign/,
    );
    expect(search.queries.filter((q) => !q.includes('company about'))).toHaveLength(3);
  });
});
