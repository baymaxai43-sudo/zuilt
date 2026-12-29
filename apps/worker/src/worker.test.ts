import { describe, expect, it } from 'vitest';
import { createLogger } from '@zuilt/logger';
import { UnconfiguredJobSource, type ClaimedJob, type JobHandler, type JobSource } from './jobs';
import { Worker } from './worker';

/** Test-only in-memory source used to exercise the loop contract. */
class TestSource implements JobSource {
  readonly name = 'test';
  heartbeat?: JobSource['heartbeat'];
  recover?: JobSource['recover'];
  queue: ClaimedJob[] = [];
  completed: string[] = [];
  failed: string[] = [];
  async claim(limit: number) {
    return this.queue.splice(0, limit);
  }
  async complete(job: ClaimedJob) {
    this.completed.push(job.id);
  }
  async fail(job: ClaimedJob) {
    this.failed.push(job.id);
  }
}

const job = (id: string, type = 'echo'): ClaimedJob => ({
  id,
  type,
  payload: {},
  attempt: 1,
  idempotencyKey: id,
});
const logger = createLogger({ level: 'silent' });
const base = { logger, pollIntervalMs: 10, shutdownTimeoutMs: 1_000 };

describe('Worker', () => {
  it('idles without fabricating work when no queue is configured', async () => {
    const worker = new Worker({
      ...base,
      source: new UnconfiguredJobSource(),
      handlers: [],
      concurrency: 2,
    });
    expect(await worker.tick()).toBe(0);
    expect(await worker.stop()).toBe(true);
  });

  it('dispatches by type, respects concurrency and records outcomes', async () => {
    const source = new TestSource();
    source.queue = [job('a'), job('b'), job('c', 'boom'), job('d', 'unknown')];
    const handlers: JobHandler[] = [
      { type: 'echo', handle: async () => {} },
      { type: 'boom', handle: async () => Promise.reject(new Error('handler error')) },
    ];
    const worker = new Worker({ ...base, source, handlers, concurrency: 2 });
    expect(await worker.tick()).toBe(2);
    await worker.stop();
    expect(source.completed.sort()).toEqual(['a', 'b']);

    const worker2 = new Worker({ ...base, source, handlers, concurrency: 5 });
    expect(await worker2.tick()).toBe(2);
    await worker2.stop();
    expect(source.failed.sort()).toEqual(['c', 'd']);
  });

  it('rejects duplicate handler registrations', () => {
    const h: JobHandler = { type: 'x', handle: async () => {} };
    expect(
      () => new Worker({ ...base, source: new TestSource(), handlers: [h, h], concurrency: 1 }),
    ).toThrow(/Duplicate/);
  });

  it('start() loops until stop() and stops promptly', async () => {
    const worker = new Worker({
      ...base,
      source: new UnconfiguredJobSource(),
      handlers: [],
      concurrency: 1,
    });
    const loop = worker.start();
    expect(worker.running).toBe(true);
    await new Promise((r) => setTimeout(r, 30));
    await worker.stop();
    await loop;
    expect(worker.running).toBe(false);
  });

  it('reports an unclean drain when jobs outlive the shutdown timeout', async () => {
    const source = new TestSource();
    source.queue = [job('slow', 'slow')];
    const worker = new Worker({
      ...base,
      shutdownTimeoutMs: 20,
      source,
      concurrency: 1,
      handlers: [{ type: 'slow', handle: () => new Promise((r) => setTimeout(r, 200)) }],
    });
    await worker.tick();
    expect(await worker.stop()).toBe(false);
  });
});

describe('Worker failure reporting', () => {
  it('logs instead of crashing when a failure cannot be recorded', async () => {
    const source = new TestSource();
    source.fail = async () => {
      throw new Error('database down');
    };
    source.queue.push(job('x', 'boom'));
    const worker = new Worker({
      ...base,
      source,
      handlers: [
        {
          type: 'boom',
          handle: async () => {
            throw new Error('handler failed');
          },
        },
      ],
      concurrency: 1,
    });
    expect(await worker.tick()).toBe(1);
    expect(await worker.stop()).toBe(true);
    expect(source.completed).toEqual([]);
  });

  it('M10: extends leases with heartbeats and aborts a job whose lease is lost', async () => {
    let beats = 0;
    const source = new TestSource();
    source.heartbeat = async () => {
      beats += 1;
      return beats < 3;
    };
    source.queue = [{ ...job('hb'), leaseToken: 'lease-1' }];
    let abortedWith: unknown = null;
    const handlers: JobHandler[] = [
      {
        type: 'echo',
        handle: (_job, ctx) =>
          new Promise<void>((resolve, reject) => {
            ctx.signal.addEventListener('abort', () => {
              abortedWith = ctx.signal.reason;
              reject(new Error('aborted'));
            });
            setTimeout(resolve, 2_000);
          }),
      },
    ];
    const worker = new Worker({
      ...base,
      source,
      handlers,
      concurrency: 1,
      heartbeatIntervalMs: 10,
    });
    await worker.tick();
    await new Promise((r) => setTimeout(r, 120));
    expect(beats).toBeGreaterThanOrEqual(3);
    expect((abortedWith as Error).message).toBe('lease_lost');
    expect(source.failed).toEqual(['hb']);
    await worker.stop();
  });

  it('M10: jobs without a lease get no heartbeats; recovery runs on start and never throws', async () => {
    const source = new TestSource();
    let beats = 0;
    source.heartbeat = async () => {
      beats += 1;
      return true;
    };
    let recovered = 0;
    source.recover = async () => {
      recovered += 1;
      return { requeued: 1, deadLettered: 0, sendsMarkedUnknown: 1 };
    };
    source.queue = [job('no-lease')];
    const handlers: JobHandler[] = [
      { type: 'echo', handle: () => new Promise((r) => setTimeout(r, 50)) },
    ];
    const worker = new Worker({
      ...base,
      source,
      handlers,
      concurrency: 1,
      heartbeatIntervalMs: 5,
    });
    const running = worker.start();
    await new Promise((r) => setTimeout(r, 100));
    await worker.stop();
    await running;
    expect(recovered).toBe(1);
    expect(beats).toBe(0);
    expect(source.completed).toEqual(['no-lease']);

    const failing = new TestSource();
    failing.recover = async () => {
      throw new Error('database down');
    };
    const w2 = new Worker({ ...base, source: failing, handlers, concurrency: 1 });
    await expect(w2.recover()).resolves.toBeUndefined();
  });
});
