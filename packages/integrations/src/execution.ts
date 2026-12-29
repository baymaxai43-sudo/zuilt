import type { Sql } from '@zuilt/db';
import { composeApprovalEmail, type ApprovedDocument } from './compose';
import { refreshTokenAad, TokenDecryptError } from './crypto';
import { GmailSendError } from './gmail';
import { GoogleOAuthError } from './google-oauth';
import { buildMimeMessage, InvalidMessageError, toGmailRaw } from './mime';
import type { GmailRuntime } from './runtime';

/**
 * The `approval.execute` job (spec §13; M10): carries out an approved email, at most once.
 *
 *  1. private.begin_approval_execution re-checks the approval in one locked transaction and,
 *     if it still holds, marks the send as started and commits — before Gmail is called.
 *  2. The handler builds exactly the approved text, gets a short-lived access token from the
 *     encrypted refresh token, checks it still holds the job's lease, and sends once.
 *  3. private.finish_approval_execution records the outcome under the send token.
 *
 * Only failures where Gmail definitely did not send are retried (the job throws a
 * RetryableExecutionError and the queue backs off). Anything that may have reached Gmail
 * becomes outcome_unknown and is never retried; a crash between 1 and 3 leaves 'sending',
 * which the next attempt or worker start turns into outcome_unknown.
 */

export const APPROVAL_EXECUTE_JOB = 'approval.execute';

/** Thrown to make the queue retry later (nothing was sent). `reason` is a stable slug. */
export class RetryableExecutionError extends Error {
  readonly reason: string;
  constructor(reason: string) {
    super(`Email not sent yet: ${reason}`);
    this.name = 'RetryableExecutionError';
    this.reason = reason;
  }
}

export interface ExecutionJob {
  id: string;
  leaseToken?: string;
}

export interface ExecutionJobContext {
  signal: AbortSignal;
  log: (msg: string, fields?: Record<string, unknown>) => void;
}

interface SendPlan {
  outcome: 'send';
  executionId: string;
  sendToken: string;
  workspaceId: string;
  approvalId: string;
  senderUserId: string;
  actionType: string;
  to: string;
  messageIdHeader: string;
  inReplyTo: string | null;
  threadId: string | null;
  opportunityTitle: string | null;
  company: string | null;
  refreshTokenCiphertext: string;
  documents: ApprovedDocument[];
}

type BeginResult =
  | SendPlan
  | {
      outcome: 'skip' | 'unknown' | 'waiting' | 'needs_approval' | 'done' | 'lease_lost';
      reason?: string;
      executionId?: string;
    };

export type FinishOutcome = 'sent' | 'retry' | 'reconnect' | 'failed' | 'unknown';

function abortReason(signal: AbortSignal): string {
  const r = signal.reason as { message?: unknown } | undefined;
  return r && r.message === 'worker_stopping' ? 'worker_stopping' : 'lease_lost';
}

export interface ApprovalExecutionDeps {
  sql: Sql;
  /** The Gmail runtime, or null when this deployment has no Gmail configuration. */
  gmail: () => GmailRuntime | null;
  /** Waits between attempts to record a send that already happened (tests pass a no-op). */
  sleep?: (ms: number) => Promise<void>;
}

export function createApprovalExecutionJobHandler(deps: ApprovalExecutionDeps) {
  const sleep = deps.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));

  async function finish(
    plan: SendPlan,
    outcome: FinishOutcome,
    reason: string | null,
    ids: { id: string | null; threadId: string | null } = { id: null, threadId: null },
  ): Promise<string> {
    // After a real send, recording it matters most: try hard before giving up (a lost
    // record becomes outcome_unknown, never a second send).
    const attempts = outcome === 'sent' ? 6 : 3;
    for (let i = 1; ; i++) {
      try {
        const [row] = await deps.sql<{ r: string }[]>`
          select private.finish_approval_execution(${plan.executionId}, ${plan.sendToken},
            ${outcome}, ${ids.id}, ${ids.threadId}, ${reason}) as r`;
        return row!.r;
      } catch (error) {
        if (i >= attempts) throw error;
        await sleep(250 * 2 ** i);
      }
    }
  }

  return {
    type: APPROVAL_EXECUTE_JOB,
    async handle(job: ExecutionJob, ctx: ExecutionJobContext): Promise<void> {
      if (!job.leaseToken) throw new Error('approval.execute needs a leased job');
      const runtime = deps.gmail();
      if (!runtime) {
        // Nothing is started without a configuration to send with; the queue retries and
        // eventually records the execution as not sent.
        throw new RetryableExecutionError('gmail_not_configured');
      }
      const [row] = await deps.sql<{ r: BeginResult }[]>`
        select private.begin_approval_execution(${job.id}, ${job.leaseToken}) as r`;
      const begin = row!.r;
      if (begin.outcome === 'lease_lost') throw new RetryableExecutionError('lease_lost');
      if (begin.outcome !== 'send') {
        ctx.log('approval execution not sent', { outcome: begin.outcome, reason: begin.reason });
        return;
      }
      const plan = begin;

      let refreshToken: string;
      try {
        refreshToken = runtime.cipher.decrypt(
          plan.refreshTokenCiphertext,
          refreshTokenAad('gmail', plan.workspaceId, plan.senderUserId),
        );
      } catch (error) {
        if (!(error instanceof TokenDecryptError)) throw error;
        await finish(plan, 'reconnect', 'encryption_key_changed');
        return;
      }

      let email;
      let raw: string;
      try {
        email = composeApprovalEmail({
          actionType: plan.actionType,
          opportunityTitle: plan.opportunityTitle,
          company: plan.company,
          documents: plan.documents,
        });
        raw = toGmailRaw(
          buildMimeMessage({
            to: plan.to,
            subject: email.subject,
            text: email.text,
            messageId: plan.messageIdHeader,
            inReplyTo: plan.inReplyTo,
          }),
        );
      } catch (error) {
        if (!(error instanceof InvalidMessageError)) throw error;
        await finish(plan, 'failed', 'invalid_message');
        return;
      }

      let accessToken: string;
      try {
        accessToken = (await runtime.oauth.refreshAccessToken(refreshToken)).accessToken;
      } catch (error) {
        if (error instanceof GoogleOAuthError && !error.retryable && error.reason !== 'network') {
          await finish(plan, 'reconnect', 'gmail_reconnect_required');
          return;
        }
        await finish(plan, 'retry', 'token_refresh_failed');
        throw new RetryableExecutionError('token_refresh_failed');
      }

      // Last check before anything can leave: this worker must still hold the job and not
      // be shutting down.
      if (ctx.signal.aborted) {
        const reason = abortReason(ctx.signal);
        await finish(plan, 'retry', reason);
        throw new RetryableExecutionError(reason);
      }

      let sent;
      try {
        sent = await runtime.client.send(accessToken, raw, plan.threadId);
      } catch (error) {
        if (error instanceof GmailSendError) {
          if (error.outcome === 'unknown') {
            await finish(plan, 'unknown', error.reason);
            ctx.log('email outcome unknown; not retried', { reason: error.reason });
            return;
          }
          if (error.reconnect) {
            await finish(plan, 'reconnect', error.reason);
            return;
          }
          if (error.retryable) {
            await finish(plan, 'retry', error.reason);
            throw new RetryableExecutionError(error.reason);
          }
          await finish(plan, 'failed', error.reason);
          return;
        }
        await finish(plan, 'unknown', 'network_unknown');
        return;
      }
      const recorded = await finish(plan, 'sent', null, sent);
      ctx.log('email sent', { executionId: plan.executionId, recorded });
    },
  };
}
