/**
 * ZUILT background worker entry point.
 *
 *   pnpm --filter @zuilt/worker dev          # watch mode
 *   node apps/worker/dist/main.js --once     # boot, validate, poll once, exit (smoke test)
 *
 * Validates env (fails fast) and checks the database. With a database it runs the
 * poll loop on the durable Postgres queue (PostgresJobSource) with the M7 specialist
 * handler; without one it idles on UnconfiguredJobSource and says so.
 */
import { EnvValidationError, getServerEnv, isDatabaseConfigured } from '@zuilt/config';
import { checkDatabase, closeSql, getSql, sqlProbe } from '@zuilt/db';
import { createLogger, isLogLevel } from '@zuilt/logger';
import { hostname } from 'node:os';
import { createSpecialistJobHandler, jobFailureReason } from '@zuilt/agent';
import { UnconfiguredJobSource, type JobHandler, type JobSource } from './jobs';
import { PostgresJobSource } from './postgres-source';
import { Worker } from './worker';
import { parsePort, startHealthServer } from './health-server';

async function main(): Promise<number> {
  const envLevel = process.env.LOG_LEVEL;
  let logger = createLogger({
    level: isLogLevel(envLevel) ? envLevel : 'info',
    bindings: { service: 'worker' },
  });

  let env;
  try {
    env = getServerEnv();
  } catch (error) {
    if (error instanceof EnvValidationError) {
      logger.fatal(error.message);
      return 1;
    }
    throw error;
  }
  logger = createLogger({
    level: env.LOG_LEVEL,
    bindings: { service: 'worker', appEnv: env.APP_ENV },
  });

  let source: JobSource;
  const handlers: JobHandler[] = [];
  if (isDatabaseConfigured(env)) {
    const sql = getSql(env, 'zuilt-worker');
    const db = await checkDatabase(sqlProbe(sql), {
      timeoutMs: env.HEALTH_DB_TIMEOUT_MS,
      onError: (err) => logger.warn('database check failed', { err }),
    });
    logger.info('database check', { database: db });
    source = new PostgresJobSource({
      sql,
      workerId: `${hostname()}:${process.pid}`.slice(0, 120),
      reasonFor: jobFailureReason,
    });
    handlers.push(createSpecialistJobHandler({ sql }));
  } else {
    logger.warn('DATABASE_URL is not set; the worker will idle (no job queue configured)');
    source = new UnconfiguredJobSource();
  }

  const worker = new Worker({
    source,
    handlers,
    logger,
    pollIntervalMs: env.WORKER_POLL_INTERVAL_MS,
    concurrency: env.WORKER_CONCURRENCY,
    shutdownTimeoutMs: env.WORKER_SHUTDOWN_TIMEOUT_MS,
  });

  if (process.argv.includes('--once')) {
    const started = await worker.tick();
    logger.info('single poll complete', { jobsStarted: started });
    await worker.stop();
    await closeSql();
    return 0;
  }

  const shutdown = async (signal: string) => {
    logger.info('shutdown requested', { signal });
    health?.close();
    const drained = await worker.stop();
    await closeSql();
    logger.info('worker stopped', { drained });
    process.exit(drained ? 0 : 1);
  };
  const health = startHealthServer(parsePort(process.env.PORT));
  if (health) logger.info('health endpoint listening', { port: process.env.PORT });

  process.once('SIGINT', () => void shutdown('SIGINT'));
  process.once('SIGTERM', () => void shutdown('SIGTERM'));

  await worker.start();
  return 0;
}

main().then(
  (code) => {
    if (code !== 0) process.exit(code);
  },
  (error: unknown) => {
    createLogger({ bindings: { service: 'worker' } }).fatal('worker crashed', { err: error });
    process.exit(1);
  },
);
