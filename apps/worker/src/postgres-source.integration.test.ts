/**
 * M7: the worker loop on the durable Postgres queue, end to end, against a THROWAWAY
 * Postgres (TEST_DATABASE_URL; the suite creates and drops its own database). A
 * scripted, TEST-ONLY AI stand-in answers the central assistant; the specialists then
 * run in the background through Worker + PostgresJobSource exactly as in production,
 * including recovery after a worker "crash" (lease expiry).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createConversation,
  createSpecialistJobHandler,
  jobFailureReason,
  listAgentExecutions,
  sendAgentMessage,
} from '@zuilt/agent';
import { TestOnlyScriptedAiProvider } from '@zuilt/ai/testing';
import type { Sql } from '@zuilt/db';
import { createTestDatabase, insertAuthUser, type TestDatabase } from '@zuilt/db/testing';
import { createLogger } from '@zuilt/logger';
import { createWorkspace } from '@zuilt/workspaces';
import { PostgresJobSource } from './postgres-source';
import { Worker } from './worker';

const baseUrl = process.env.TEST_DATABASE_URL;
const logger = createLogger({ level: 'silent' });

describe.skipIf(!baseUrl)('worker on the Postgres queue (TEST_DATABASE_URL)', () => {
  let db: TestDatabase;
  let sql: Sql;
  let actor: { userId: string; email: string };
  let ws: string;

  const ai = new TestOnlyScriptedAiProvider((req) =>
    req.tools
      ? { text: '' }
      : {
          data: {
            reply: 'I will check your CV in the background.',
            objective: 'Check my CV',
            intent: 'request_task',
            missingInformation: [],
            clarificationQuestions: [],
            proposedContext: [],
            references: [],
          },
        },
  );

  const newWorker = (id: string) =>
    new Worker({
      source: new PostgresJobSource({ sql, workerId: id, reasonFor: jobFailureReason }),
      handlers: [createSpecialistJobHandler({ sql })],
      logger,
      pollIntervalMs: 10,
      concurrency: 4,
      shutdownTimeoutMs: 5_000,
    });

  async function ask(content: string) {
    await sql`update public.ai_usage_events set created_at = now() - interval '2 minutes'`;
    const conv = await createConversation(sql, actor, ws, {});
    await sendAgentMessage({ sql, actor, ai }, ws, conv.id, content);
    return (await listAgentExecutions(sql, actor, ws, { limit: 1 }))[0]!;
  }

  beforeAll(async () => {
    db = await createTestDatabase(baseUrl!, 'worker');
    sql = db.sql;
    const u = await insertAuthUser(sql, { email: 'worker@a7.test' });
    actor = { userId: u.id, email: u.email };
    ws = (await createWorkspace(sql, actor, { name: 'Ada' })).workspaceId;
  }, 60_000);

  afterAll(async () => {
    await db?.drop();
  });

  it('runs queued specialists in the background and completes the execution', async () => {
    const execution = await ask('Check my CV please');
    expect(execution.status).toBe('queued');
    const worker = newWorker('w1');
    expect(await worker.tick()).toBe(2);
    expect(await worker.stop()).toBe(true);
    const [done] = await listAgentExecutions(sql, actor, ws, { limit: 1 });
    expect(done).toMatchObject({ id: execution.id, status: 'completed' });
    expect(done!.steps.map((s) => [s.specialist, s.status])).toEqual([
      ['context', 'completed'],
      ['cv_intelligence', 'completed'],
    ]);
    expect(done!.steps[1]!.summary).toMatch(/no CVs in the CV Library yet/);
  });

  it('a restarted worker picks up jobs a crashed worker left behind', async () => {
    const execution = await ask('Check my CV again');
    // Worker 1 claims and dies without finishing.
    const dead = new PostgresJobSource({ sql, workerId: 'dead', leaseSeconds: 10 });
    const claimed = await dead.claim(10);
    expect(claimed).toHaveLength(2);
    expect(claimed.every((j) => j.leaseToken)).toBe(true);
    const [running] = await listAgentExecutions(sql, actor, ws, { limit: 1 });
    expect(running!.status).toBe('running');
    // Not before the lease runs out…
    const early = newWorker('w2');
    expect(await early.tick()).toBe(0);
    await early.stop();
    // …then the lease expires and a fresh worker recovers the work.
    await sql`update public.background_jobs set locked_until = now() - interval '1 second'
      where id in ${sql(claimed.map((j) => j.id))}`;
    const worker = newWorker('w3');
    expect(await worker.tick()).toBe(2);
    await worker.stop();
    const [done] = await listAgentExecutions(sql, actor, ws, { limit: 1 });
    expect(done).toMatchObject({ id: execution.id, status: 'completed' });
    expect(done!.steps.every((s) => s.attempts === 2)).toBe(true);
    // The dead worker's late completion is refused (no double processing).
    await dead.complete(claimed[0]!);
    const jobs = await sql<{ locked_by: string | null; status: string }[]>`
      select locked_by, status from public.background_jobs where id = ${claimed[0]!.id}`;
    expect(jobs[0]).toMatchObject({ status: 'succeeded', locked_by: null });
  });
});
