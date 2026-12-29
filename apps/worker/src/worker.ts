import type { Logger } from '@zuilt/logger';
import type { ClaimedJob, JobHandler, JobSource } from './jobs';

export interface WorkerOptions {
  source: JobSource;
  handlers: JobHandler[];
  logger: Logger;
  pollIntervalMs: number;
  concurrency: number;
  shutdownTimeoutMs: number;
  /**
   * How often a running job's lease is extended (sources with heartbeats). Default 60 s;
   * keep it well under the source's lease. A refused heartbeat aborts that job.
   */
  heartbeatIntervalMs?: number;
}

/**
 * Poll loop: claims jobs from a JobSource, dispatches them to handlers by type, limits
 * concurrency, keeps each running job's lease alive with heartbeats (aborting the job if
 * its lease is lost), recovers what a crashed worker left behind on start, and drains
 * in-flight work on shutdown. Retry policy, leases and recovery rules belong to the
 * JobSource (PostgresJobSource, M7/M10).
 */
export class Worker {
  readonly #opts: WorkerOptions;
  readonly #handlers: Map<string, JobHandler>;
  readonly #inFlight = new Set<Promise<void>>();
  readonly #abort = new AbortController();
  #running = false;
  #sleepTimer: ReturnType<typeof setTimeout> | undefined;
  #wake: (() => void) | undefined;

  constructor(opts: WorkerOptions) {
    this.#opts = opts;
    this.#handlers = new Map();
    for (const handler of opts.handlers) {
      if (this.#handlers.has(handler.type))
        throw new Error(`Duplicate job handler for type "${handler.type}"`);
      this.#handlers.set(handler.type, handler);
    }
  }

  get running(): boolean {
    return this.#running;
  }

  get inFlight(): number {
    return this.#inFlight.size;
  }

  /** One poll: claim up to the free capacity and dispatch. Returns jobs started. */
  async tick(): Promise<number> {
    const capacity = this.#opts.concurrency - this.#inFlight.size;
    if (capacity <= 0 || this.#abort.signal.aborted) return 0;
    const jobs = await this.#opts.source.claim(capacity);
    for (const job of jobs) {
      const task = this.#run(job).finally(() => this.#inFlight.delete(task));
      this.#inFlight.add(task);
    }
    return jobs.length;
  }

  async #run(job: ClaimedJob): Promise<void> {
    const log = this.#opts.logger.child({ jobId: job.id, jobType: job.type, attempt: job.attempt });
    const handler = this.#handlers.get(job.type);
    if (!handler) {
      log.error('no handler registered for job type');
      await this.#reportFailure(job, new Error(`No handler for job type ${job.type}`), log);
      return;
    }
    // Per-job signal: aborted on shutdown or when the job's lease is lost.
    const jobAbort = new AbortController();
    const onStop = () => jobAbort.abort(new Error('worker_stopping'));
    this.#abort.signal.addEventListener('abort', onStop, { once: true });
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    if (this.#opts.source.heartbeat && job.leaseToken) {
      heartbeat = setInterval(() => {
        this.#opts.source.heartbeat!(job).then(
          (ok) => {
            if (!ok && !jobAbort.signal.aborted) {
              log.warn('job lease lost; aborting job');
              jobAbort.abort(new Error('lease_lost'));
            }
          },
          (err: unknown) => log.warn('heartbeat failed', { err }),
        );
      }, this.#opts.heartbeatIntervalMs ?? 60_000);
      heartbeat.unref?.();
    }
    try {
      await handler.handle(job, {
        signal: jobAbort.signal,
        log: (msg, fields) => log.info(msg, fields),
      });
      await this.#opts.source.complete(job);
      log.info('job completed');
    } catch (error) {
      log.warn('job failed', { err: error });
      await this.#reportFailure(job, error, log);
    } finally {
      if (heartbeat) clearInterval(heartbeat);
      this.#abort.signal.removeEventListener('abort', onStop);
    }
  }

  /** Wait until the jobs started so far have finished (without stopping the worker). */
  async idle(): Promise<void> {
    while (this.#inFlight.size > 0) await Promise.allSettled([...this.#inFlight]);
  }

  /** Recover work left behind by a crashed or restarted worker. Never throws. */
  async recover(): Promise<void> {
    if (!this.#opts.source.recover) return;
    try {
      const report = await this.#opts.source.recover();
      this.#opts.logger.info('recovery on start', { ...report });
    } catch (error) {
      this.#opts.logger.error('recovery on start failed', { err: error });
    }
  }

  /** A failure that cannot be recorded (database down) is logged, never thrown: the
   * job's lease expires and the queue hands it out again. */
  async #reportFailure(job: ClaimedJob, error: unknown, log: Logger): Promise<void> {
    try {
      await this.#opts.source.fail(job, error);
    } catch (failError) {
      log.error('could not record job failure', { err: failError });
    }
  }

  /** Run until stop() is called. */
  async start(): Promise<void> {
    if (this.#running) return;
    this.#running = true;
    await this.recover();
    this.#opts.logger.info('worker started', {
      source: this.#opts.source.name,
      handlers: [...this.#handlers.keys()],
      concurrency: this.#opts.concurrency,
      pollIntervalMs: this.#opts.pollIntervalMs,
    });
    while (!this.#abort.signal.aborted) {
      try {
        await this.tick();
      } catch (error) {
        this.#opts.logger.error('poll failed', { err: error });
      }
      await this.#sleep(this.#opts.pollIntervalMs);
    }
  }

  #sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      this.#wake = resolve;
      this.#sleepTimer = setTimeout(resolve, ms);
    });
  }

  /** Stop polling and wait (bounded) for in-flight jobs. Returns true if drained cleanly. */
  async stop(): Promise<boolean> {
    this.#abort.abort();
    if (this.#sleepTimer) clearTimeout(this.#sleepTimer);
    this.#wake?.();
    this.#running = false;
    if (this.#inFlight.size === 0) return true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const drained = await Promise.race([
      Promise.allSettled([...this.#inFlight]).then(() => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), this.#opts.shutdownTimeoutMs);
      }),
    ]);
    clearTimeout(timer);
    return drained;
  }
}
