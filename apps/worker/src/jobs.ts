/**
 * Contracts for background work. These are the seams the durable queue (M10)
 * implements; M1 only ships the interfaces and a source that never yields jobs.
 *
 * Planned M10 implementation: a Postgres-backed `background_jobs` table claimed
 * with `FOR UPDATE SKIP LOCKED`, lease expiry for crash recovery, idempotency
 * keys, capped exponential retries and an audit trail (see docs/architecture.md).
 */

export interface ClaimedJob<TPayload = unknown> {
  id: string;
  type: string;
  payload: TPayload;
  attempt: number;
  /** Idempotency key: handlers must be safe to re-run with the same key. */
  idempotencyKey: string;
}

export interface JobContext {
  signal: AbortSignal;
  log: (msg: string, fields?: Record<string, unknown>) => void;
}

export interface JobHandler<TPayload = unknown> {
  readonly type: string;
  handle(job: ClaimedJob<TPayload>, ctx: JobContext): Promise<void>;
}

export interface JobSource {
  readonly name: string;
  /** Claim up to `limit` runnable jobs. Must never hand the same job to two workers. */
  claim(limit: number): Promise<ClaimedJob[]>;
  complete(job: ClaimedJob): Promise<void>;
  fail(job: ClaimedJob, error: unknown): Promise<void>;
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
