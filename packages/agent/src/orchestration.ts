import { z } from 'zod';
import type { Sql } from '@zuilt/db';
import { AppError } from '@zuilt/errors';
import { SPECIALIST_RUNNERS, type SpecialistRunner } from './specialist-runners';
import { isSpecialistName, type SpecialistName } from './specialists';

/**
 * Background execution of specialist steps (M7). The worker claims `agent.specialist`
 * jobs from the Postgres queue (private.claim_background_jobs) and hands each to this
 * handler. One job = one specialist step, so a failing or slow specialist never holds
 * up or breaks the others:
 *
 *  - the specialist reads as the requesting member (RLS, conversation scope); if that
 *    member lost access, the step fails permanently with `access_revoked`;
 *  - any other error is thrown: the worker reports it and the queue retries with
 *    backoff, then marks only this step failed (private.fail_background_job);
 *  - each run is bounded by a timeout;
 *  - results are written only while the job's lease is held
 *    (private.record_agent_step_result), so a re-claimed job cannot be written twice.
 */

export const AGENT_SPECIALIST_JOB = 'agent.specialist';
export const SPECIALIST_TIMEOUT_MS = 30_000;
/** Specialists that call external providers get longer (the worker's lease is 300 s). */
export const SPECIALIST_TIMEOUTS: Partial<Record<SpecialistName, number>> = {
  discovery: 240_000,
  research: 120_000,
  matching: 60_000,
  // Several AI drafts in a row (each call has its own 60 s timeout).
  application: 240_000,
  communication: 150_000,
};

/** The parts of a claimed queue job this handler needs (structurally the worker's job). */
export interface SpecialistJob {
  id: string;
  type: string;
  payload: unknown;
  attempt: number;
  leaseToken?: string;
}

export interface SpecialistJobContext {
  signal: AbortSignal;
  log: (msg: string, fields?: Record<string, unknown>) => void;
}

export class SpecialistTimeoutError extends Error {
  readonly reason = 'timeout';
  constructor(specialist: string) {
    super(`Specialist ${specialist} timed out`);
  }
}

const payloadSchema = z.object({ stepId: z.uuid(), executionId: z.uuid() });

interface StepRow {
  step_id: string;
  specialist: string;
  requested_by: string;
  workspace_id: string;
  conversation_id: string;
  campaign_id: string | null;
}

/** Errors that mean the requester can no longer see this scope: do not retry. */
function isAccessError(error: unknown): boolean {
  return (
    error instanceof AppError &&
    (error.code === 'NOT_FOUND' || error.code === 'FORBIDDEN' || error.code === 'UNAUTHENTICATED')
  );
}

function withTimeout<T>(work: Promise<T>, ms: number, specialist: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new SpecialistTimeoutError(specialist)), ms);
  });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

export interface SpecialistJobHandlerOptions {
  /** The worker's own connection (not a user context): reads the step, writes results. */
  sql: Sql;
  runners?: Partial<Record<SpecialistName, SpecialistRunner>>;
  timeoutMs?: number;
}

export function createSpecialistJobHandler(options: SpecialistJobHandlerOptions) {
  const runners = options.runners ?? SPECIALIST_RUNNERS;
  const timeoutFor = (name: string) =>
    options.timeoutMs ??
    (isSpecialistName(name) ? SPECIALIST_TIMEOUTS[name] : undefined) ??
    SPECIALIST_TIMEOUT_MS;
  const { sql } = options;

  async function record(
    job: SpecialistJob,
    status: 'completed' | 'failed',
    summary: string,
    output: Record<string, unknown>,
    reason: string | null,
  ): Promise<boolean> {
    const [row] = await sql<{ ok: boolean }[]>`
      select private.record_agent_step_result(${job.id}, ${job.leaseToken!}, ${status},
        ${summary}, ${sql.json(output as never)}, ${reason}) as ok`;
    return row?.ok === true;
  }

  return {
    type: AGENT_SPECIALIST_JOB,
    async handle(job: SpecialistJob, ctx: SpecialistJobContext): Promise<void> {
      if (!job.leaseToken) throw new Error('specialist job claimed without a lease');
      const [step] = await sql<StepRow[]>`
        select s.id as step_id, s.specialist, e.requested_by, e.workspace_id,
               e.conversation_id, e.campaign_id
        from public.agent_execution_steps s
        join public.agent_executions e on e.id = s.execution_id
        where s.job_id = ${job.id} and s.status in ('queued', 'running')`;
      if (!step) {
        ctx.log('specialist step no longer exists; nothing to do');
        return;
      }
      const parsed = payloadSchema.safeParse(job.payload);
      const runner = isSpecialistName(step.specialist) ? runners[step.specialist] : undefined;
      if (!parsed.success || parsed.data.stepId !== step.step_id || !runner) {
        await record(
          job,
          'failed',
          'This specialist is not available in this version.',
          {},
          parsed.success && parsed.data.stepId === step.step_id ? 'not_available' : 'invalid_job',
        );
        return;
      }

      let result;
      try {
        result = await withTimeout(
          runner({
            sql,
            actor: { userId: step.requested_by },
            workspaceId: step.workspace_id,
            conversationId: step.conversation_id,
            campaignId: step.campaign_id,
            job: { id: job.id, leaseToken: job.leaseToken },
            signal: AbortSignal.any([ctx.signal, AbortSignal.timeout(timeoutFor(step.specialist))]),
          }),
          timeoutFor(step.specialist),
          step.specialist,
        );
      } catch (error) {
        if (isAccessError(error)) {
          const written = await record(
            job,
            'failed',
            'This specialist could no longer read the information for this request, so it stopped. Nothing was changed.',
            {},
            'access_revoked',
          );
          ctx.log('specialist stopped: requester lost access', { written });
          return;
        }
        throw error;
      }
      const written = await record(job, 'completed', result.summary, result.output, null);
      if (!written) ctx.log('specialist result not recorded: lease lost', { stepId: step.step_id });
    },
  };
}

/** A safe, stable reason for the queue's last_error (never a raw message). */
export function jobFailureReason(error: unknown): string {
  if (error instanceof SpecialistTimeoutError) return 'timeout';
  if (error instanceof AppError) return error.code.toLowerCase();
  if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError'))
    return 'timeout';
  // Provider errors (search, page fetch) carry a stable slug reason.
  const reason = (error as { reason?: unknown } | null)?.reason;
  if (typeof reason === 'string' && /^[a-z0-9_]{1,64}$/.test(reason)) return reason;
  return 'job_failed';
}
