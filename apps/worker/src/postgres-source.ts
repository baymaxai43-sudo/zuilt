import type { Sql } from '@zuilt/db';
import type { ClaimedJob, JobSource, RecoveryReport } from './jobs';

/**
 * Durable job source on the Postgres `background_jobs` table (M7; spec §13, owner
 * decision "Postgres-backed queue, no Redis"). The queue rules live in SQL:
 *
 *  - private.claim_background_jobs: FOR UPDATE SKIP LOCKED, so two workers never get
 *    the same job; each claim takes a lease (token + expiry); a job whose lease expired
 *    (worker crashed or restarted) is claimed again while attempts remain;
 *  - private.complete_background_job: only under the current lease;
 *  - private.fail_background_job: retried after a capped exponential backoff (with
 *    jitter), then given up — for a specialist job, only that step fails; every given-up
 *    job is copied to background_job_dead_letters (M10);
 *  - private.heartbeat_background_job (M10): extends the lease while the handler runs;
 *  - private.recover_background_jobs (M10): on start, expired leases go back to the queue
 *    (or to the dead letters) and interrupted email sends become outcome_unknown.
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
  /** Random source for retry jitter (tests pass a fixed one). */
  random?: () => number;
}

/** 15 s, 30 s, 60 s … capped at 10 minutes. */
export function retryDelaySeconds(attempt: number): number {
  return Math.min(600, 15 * 2 ** Math.max(0, attempt - 1));
}

/**
 * The delay actually used: the exponential delay with ±20% jitter, so jobs that failed
 * together (a provider outage) do not all retry in the same second. Never below 1 s.
 */
export function jitteredRetryDelaySeconds(
  attempt: number,
  random: () => number = Math.random,
): number {
  const base = retryDelaySeconds(attempt);
  return Math.max(1, Math.round(base * (0.8 + 0.4 * random())));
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
  readonly #random: () => number;

  constructor(opts: PostgresJobSourceOptions) {
    this.#sql = opts.sql;
    this.#workerId = opts.workerId;
    this.#leaseSeconds = opts.leaseSeconds ?? 120;
    this.#reasonFor = opts.reasonFor ?? (() => 'job_failed');
    this.#random = opts.random ?? Math.random;
  }

  get leaseSeconds(): number {
    return this.#leaseSeconds;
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
      ${/^[a-z0-9_]{1,64}$/.test(reason) ? reason : 'job_failed'},
      ${jitteredRetryDelaySeconds(job.attempt, this.#random)})`;
  }

  async heartbeat(job: ClaimedJob): Promise<boolean> {
    if (!job.leaseToken) return true;
    const [row] = await this.#sql<{ ok: boolean }[]>`
      select private.heartbeat_background_job(${job.id}, ${job.leaseToken}, ${this.#leaseSeconds}) as ok`;
    return row?.ok === true;
  }

  async recover(): Promise<RecoveryReport> {
    const [row] = await this.#sql<{ r: RecoveryReport }[]>`
      select private.recover_background_jobs(${this.#workerId}) as r`;
    return {
      requeued: row?.r.requeued ?? 0,
      deadLettered: row?.r.deadLettered ?? 0,
      sendsMarkedUnknown: row?.r.sendsMarkedUnknown ?? 0,
    };
  }
}
