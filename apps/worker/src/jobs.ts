/**
 * Contracts for background work. `PostgresJobSource` (postgres-source.ts, M7) is the
 * durable implementation: the `background_jobs` table claimed with `FOR UPDATE SKIP
 * LOCKED`, leases for crash recovery, idempotency keys and capped retries with
 * backoff. `UnconfiguredJobSource` is used when no database is configured.
 */

export interface ClaimedJob<TPayload = unknown> {
  id: string;
  type: string;
  payload: TPayload;
  attempt: number;
  /** Idempotency key: handlers must be safe to re-run with the same key. */
  idempotencyKey: string;
  /** Lease held for this attempt (durable sources); results are written only under it. */
  leaseToken?: string;
}

export interface JobContext {
  signal: AbortSignal;
  log: (msg: string, fields?: Record<string, unknown>) => void;
}

export interface JobHandler<TPayload = unknown> {
  readonly type: string;
  handle(job: ClaimedJob<TPayload>, ctx: JobContext): Promise<void>;
}

export interface RecoveryReport {
  requeued: number;
  deadLettered: number;
  sendsMarkedUnknown: number;
}

export interface JobSource {
  readonly name: string;
  /** Claim up to `limit` runnable jobs. Must never hand the same job to two workers. */
  claim(limit: number): Promise<ClaimedJob[]>;
  complete(job: ClaimedJob): Promise<void>;
  fail(job: ClaimedJob, error: unknown): Promise<void>;
  /**
   * Extend the job's lease while it runs (M10). False when the lease is no longer this
   * worker's: the job is aborted. Sources without leases omit it.
   */
  heartbeat?(job: ClaimedJob): Promise<boolean>;
  /** Recover work a crashed or restarted worker left behind (run once on start, M10). */
  recover?(): Promise<RecoveryReport>;
}

/** Used until the durable queue exists. Yields nothing; never fabricates work. */
export class UnconfiguredJobSource implements JobSource {
  readonly name = 'unconfigured';
  async claim(): Promise<ClaimedJob[]> {
    return [];
  }
  async complete(): Promise<void> {}
  async fail(): Promise<void> {}
}
