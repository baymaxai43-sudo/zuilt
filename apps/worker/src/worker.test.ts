import { describe, expect, it } from 'vitest';
import { createLogger } from '@zuilt/logger';
import { UnconfiguredJobSource, type ClaimedJob, type JobHandler, type JobSource } from './jobs';
import { Worker } from './worker';

/** Test-only in-memory source used to exercise the loop contract. */
class TestSource implements JobSource {
  readonly name = 'test';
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
});
