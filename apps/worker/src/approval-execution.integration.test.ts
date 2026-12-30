/**
 * M10: approved emails through the real Worker loop and PostgresJobSource against a
 * THROWAWAY Postgres (TEST_DATABASE_URL). Gmail is the TEST-ONLY FakeGoogle. Covers sending
 * through the worker, restart recovery on start (a crash mid-send is never re-sent), lease
 * heartbeats on the real queue and duplicate jobs for one approval.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createApplication,
  decideApproval,
  requestApproval,
  saveApplicationDocument,
} from '@zuilt/applications';
import { createCampaign, createCampaignInput } from '@zuilt/campaigns';
import type { Sql } from '@zuilt/db';
import { createTestDatabase, insertAuthUser, type TestDatabase } from '@zuilt/db/testing';
import {
  completeGmailConnection,
  createApprovalExecutionJobHandler,
  startGmailConnection,
} from '@zuilt/integrations';
import { FakeGoogle } from '@zuilt/integrations/testing';
import { createLogger } from '@zuilt/logger';
import { createWorkspace } from '@zuilt/workspaces';
import type { JobHandler } from './jobs';
import { PostgresJobSource } from './postgres-source';
import { Worker } from './worker';

const baseUrl = process.env.TEST_DATABASE_URL;
const logger = createLogger({ level: 'silent' });

describe.skipIf(!baseUrl)('approval execution on the worker (TEST_DATABASE_URL)', () => {
  let db: TestDatabase;
  let sql: Sql;
  let owner: { userId: string; email: string };
  let ws: string;
  let seq = 0;
  const google = new FakeGoogle();
  const runtime = google.runtime();

  const newWorker = (id: string, handler?: JobHandler, heartbeatIntervalMs?: number) =>
    new Worker({
      source: new PostgresJobSource({ sql, workerId: id, leaseSeconds: 30 }),
      handlers: [
        handler ??
          (createApprovalExecutionJobHandler({
            sql,
            gmail: () => runtime,
          }) as unknown as JobHandler),
      ],
      logger,
      pollIntervalMs: 10,
      concurrency: 4,
      shutdownTimeoutMs: 5_000,
      heartbeatIntervalMs,
    });

  async function approvedEmail() {
    const n = ++seq;
    const campaign = await createCampaign(
      sql,
      owner,
      ws,
      createCampaignInput.parse({ name: `C${n}`, targetRole: 'Frontend Developer' }),
    );
    const url = `https://jobs.acme.com/${n}`;
    const [opp] = await sql<{ id: string }[]>`
      insert into public.opportunities (
        workspace_id, campaign_id, title, company, application_url, source_url, source_host,
        source_provider, retrieved_via, verification, fetched_at, url_key, fingerprint
      ) values (${ws}, ${campaign.id}, 'Frontend Engineer', ${`Acme ${n}`}, ${url}, ${url}, 'jobs.acme.com',
        'serper', 'listing_page', 'verified', now(), ${`k${n}`}, ${`f${n}`}) returning id`;
    const app = await createApplication(sql, owner, ws, campaign.id, { opportunityId: opp!.id });
    await saveApplicationDocument(sql, owner, ws, app.id, {
      kind: 'outreach_message',
      text: `Subject: Hello ${n}\n\nDear team,\n\nA note.\n\nAda`,
    });
    const a = await requestApproval(sql, owner, ws, app.id, {
      actionType: 'send_email',
      destination: `hr@acme${n}.com`,
    });
    await decideApproval(sql, owner, ws, a.id, { decision: 'approve' });
    return a.id;
  }

  const execStatus = async (approvalId: string) =>
    (
      await sql<{ status: string; job_id: string }[]>`
        select status, job_id from public.approval_executions where approval_id = ${approvalId}`
    )[0]!;

  beforeAll(async () => {
    db = await createTestDatabase(baseUrl!, 'workerexec');
    // This suite covers Ask first and explicit Autopilot; new campaigns start on Autopilot
    // (phase 5), which has its own suite.
    await db.sql`alter table public.campaigns disable trigger campaigns_autopilot_default`;
    sql = db.sql;
    const u = await insertAuthUser(sql, { email: 'owner@worker-m10.test' });
    owner = { userId: u.id, email: u.email };
    ws = (await createWorkspace(sql, owner, { name: 'Ada' })).workspaceId;
    const { authorizationUrl } = await startGmailConnection(sql, owner, ws, runtime);
    const { code, state } = google.consent(authorizationUrl);
    await completeGmailConnection(sql, runtime, { state, code, error: null });
  }, 60_000);

  afterAll(async () => {
    await db?.drop();
  });

  it('the worker sends an approved email once; a duplicate job for it sends nothing', async () => {
    const approvalId = await approvedEmail();
    const worker = newWorker('w1');
    expect(await worker.tick()).toBe(1);
    await worker.idle();
    await worker.stop();
    expect((await execStatus(approvalId)).status).toBe('sent');
    expect(google.sent).toHaveLength(1);
    await sql`
      insert into public.background_jobs (workspace_id, type, payload, idempotency_key)
      values (${ws}, 'approval.execute', ${sql.json({ approvalId })}, 'dup-1')`;
    const again = newWorker('w2');
    expect(await again.tick()).toBe(1);
    await again.idle();
    await again.stop();
    expect(google.sent).toHaveLength(1);
    expect(google.sendCalls).toBe(1);
  });

  it('restart: a worker that crashed mid-send is recovered on start and the email is never re-sent', async () => {
    const approvalId = await approvedEmail();
    // The crashed worker claimed the job and started the send (state committed), then died.
    const dead = new PostgresJobSource({ sql, workerId: 'dead', leaseSeconds: 10 });
    const [claimed] = await dead.claim(1);
    await sql`select private.begin_approval_execution(${claimed!.id}, ${claimed!.leaseToken!})`;
    expect((await execStatus(approvalId)).status).toBe('sending');
    await sql`update public.background_jobs set locked_until = now() - interval '1 second'
      where id = ${claimed!.id}`;
    const restarted = newWorker('w3');
    await restarted.recover();
    expect((await execStatus(approvalId)).status).toBe('outcome_unknown');
    expect(await restarted.tick()).toBe(1); // the requeued job runs and refuses to send
    await restarted.idle();
    await restarted.stop();
    expect(google.sendCalls).toBe(1);
    expect((await execStatus(approvalId)).status).toBe('outcome_unknown');
    const [job] = await sql<{ status: string; attempts: number }[]>`
      select status, attempts from public.background_jobs where id = ${claimed!.id}`;
    expect(job).toMatchObject({ status: 'succeeded', attempts: 2 });
  });

  it('heartbeats keep a long job leased on the real queue', async () => {
    const approvalId = await approvedEmail();
    const { job_id } = await execStatus(approvalId);
    const inner = createApprovalExecutionJobHandler({ sql, gmail: () => runtime });
    const slow: JobHandler = {
      type: 'approval.execute',
      handle: async (j, ctx) => {
        await new Promise((r) => setTimeout(r, 150));
        await inner.handle(j, ctx);
      },
    };
    const worker = newWorker('w4', slow, 20);
    expect(await worker.tick()).toBe(1);
    await new Promise((r) => setTimeout(r, 80));
    const [mid] = await sql<{ heartbeat_at: Date | null }[]>`
      select heartbeat_at from public.background_jobs where id = ${job_id}`;
    expect(mid!.heartbeat_at).not.toBeNull();
    await worker.idle();
    await worker.stop();
    expect((await execStatus(approvalId)).status).toBe('sent');
  });
});
