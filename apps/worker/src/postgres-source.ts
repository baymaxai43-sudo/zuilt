import type { Sql } from '@zuilt/db';
import type { ClaimedJob, JobSource } from './jobs';

/**
 * Durable job source on the Postgres `background_jobs` table (M7; spec §13, owner
 * decision "Postgres-backed queue, no Redis"). The queue rules live in SQL:
 *
 *  - private.claim_background_jobs: FOR UPDATE SKIP LOCKED, so two workers never get
 *    the same job; each claim takes a lease (token + expiry); a job whose lease expired
 *    (worker crashed or restarted) is claimed again while attempts remain;
 *  - private.complete_background_job: only under the current lease;
 *  - private.fail_background_job: retried after a capped exponential backoff, then
 *    given up — for a specialist job, only that step fails.
 *
 * The worker connects with its own database role (never the browser's); these
 * functions are not granted to API roles.
 */

export interface PostgresJobSourceOptions {
  sql: Sql;
  workerId: string;
  leaseSeconds?: number;
  /** Maps an error to a short stable reason for last_error (never a raw message). */
  reasonFor?: (error: unknown) => string;
}

/** 15 s, 30 s, 60 s … capped at 10 minutes. */
export function retryDelaySeconds(attempt: number): number {
  return Math.min(600, 15 * 2 ** Math.max(0, attempt - 1));
}

interface ClaimRow {
  id: string;
  type: string;
  payload: unknown;
  attempt: number;
  idempotency_key: string;
  lease_token: string;
}

export class PostgresJobSource implements JobSource {
  readonly name = 'postgres';
  readonly #sql: Sql;
  readonly #workerId: string;
  readonly #leaseSeconds: number;
  readonly #reasonFor: (error: unknown) => string;

  constructor(opts: PostgresJobSourceOptions) {
    this.#sql = opts.sql;
    this.#workerId = opts.workerId;
    this.#leaseSeconds = opts.leaseSeconds ?? 120;
    this.#reasonFor = opts.reasonFor ?? (() => 'job_failed');
  }

  async claim(limit: number): Promise<ClaimedJob[]> {
    const rows = await this.#sql<ClaimRow[]>`
      select * from private.claim_background_jobs(${this.#workerId}, ${limit}, ${this.#leaseSeconds})`;
    return rows.map((r) => ({
      id: r.id,
      type: r.type,
      payload: r.payload,
      attempt: r.attempt,
      idempotencyKey: r.idempotency_key,
      leaseToken: r.lease_token,
    }));
  }

  async complete(job: ClaimedJob): Promise<void> {
    await this.#sql`select private.complete_background_job(${job.id}, ${job.leaseToken ?? null})`;
  }

  async fail(job: ClaimedJob, error: unknown): Promise<void> {
    const reason = this.#reasonFor(error);
    await this.#sql`select private.fail_background_job(${job.id}, ${job.leaseToken ?? null},
      ${/^[a-z0-9_]{1,64}$/.test(reason) ? reason : 'job_failed'}, ${retryDelaySeconds(job.attempt)})`;
  }
}
