/**
 * ZUILT backend service entry point (the one Rumpty service): the HTTP API and the
 * background job worker in one process.
 *
 *   pnpm --filter @zuilt/worker dev          # watch mode (API on PORT, default 4000)
 *   node apps/worker/dist/main.js --once     # boot, validate, poll once, exit (smoke test)
 *
 * Validates env (fails fast) and checks the database. It serves the API (@zuilt/api:
 * every /api/* route, /health with database and configuration status, CORS for
 * CORS_ALLOWED_ORIGINS, bearer-token auth verified with Supabase) on PORT. With a
 * database it also runs the
 * poll loop on the durable Postgres queue (PostgresJobSource) with the M7 specialist
 * handler (M7–M9 specialists), the M8 discovery handler and the M10 approval execution
 * handler (approved emails sent with the member's Gmail, at most once; recovery of
 * interrupted work on start, lease heartbeats); without one it idles on UnconfiguredJobSource
 * and says so. Search (Serper) and listing pages (Firecrawl) report "not configured"
 * without their keys; nothing is invented.
 */
import { getAiProvider } from '@zuilt/ai';
import {
  EnvValidationError,
  getServerEnv,
  gmailStartupReport,
  isDatabaseConfigured,
} from '@zuilt/config';
import { checkDatabase, closeSql, getSql, sqlProbe } from '@zuilt/db';
import { createLogger, isLogLevel } from '@zuilt/logger';
import { hostname } from 'node:os';
import {
  createSpecialistJobHandler,
  afterCampaignSearch,
  createSpecialistRunners,
  jobFailureReason,
  scheduleDueCampaignRuns,
} from '@zuilt/agent';
import { FirecrawlAdapter } from '@zuilt/identity';
import { createApprovalExecutionJobHandler, gmailRuntimeFromEnv } from '@zuilt/integrations';
import {
  createDiscoveryJobHandler,
  createListingPageFetcher,
  SerperSearchProvider,
  type OpportunityDeps,
} from '@zuilt/opportunities';
import { UnconfiguredJobSource, type JobHandler, type JobSource } from './jobs';
import { PostgresJobSource } from './postgres-source';
import { Worker } from './worker';
import { createDefaultApiApp, startApiServer } from '@zuilt/api';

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

  // M10: say once, by variable name only, whether Gmail sending can run. A partial or
  // malformed configuration is "not configured" (logged as a warning), never a crash.
  const gmail = gmailStartupReport(env);
  logger[gmail.level](gmail.message, {
    configured: gmail.configured,
    ...(gmail.missing ? { missing: gmail.missing } : {}),
    ...(gmail.problems ? { problems: gmail.problems } : {}),
  });

  let source: JobSource;
  const handlers: JobHandler[] = [];
  let startScheduler: (() => () => void) | null = null;
  const leaseSeconds = 300;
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
      // Discovery opens several pages politely; leases outlast the longest specialist.
      leaseSeconds,
      reasonFor: jobFailureReason,
    });
    const opportunityDeps: OpportunityDeps = {
      // Phase 4: gigs and local businesses too, with the contact email a company shows.
      findTargets: true,
      search: new SerperSearchProvider({ apiKey: env.SERPER_API_KEY, apiUrl: env.SERPER_API_URL }),
      pages: createListingPageFetcher({
        adapter: new FirecrawlAdapter({
          apiKey: env.FIRECRAWL_API_KEY,
          apiUrl: env.FIRECRAWL_API_URL,
        }),
      }),
    };
    logger.info('opportunity providers', {
      search: opportunityDeps.search.isConfigured(),
      listingPages: opportunityDeps.pages.configured,
    });
    // M9: the Application and Communication specialists write AI drafts (Gemini only).
    const ai = getAiProvider(env);
    // M10: approved emails are sent with the requester's Gmail (send-only), at most once.
    const gmailRuntime = gmailRuntimeFromEnv(env);
    logger.info('application drafting', { ai: ai.isConfigured() });
    handlers.push(
      createSpecialistJobHandler({
        sql,
        runners: createSpecialistRunners(opportunityDeps, { ai }),
      }),
      createDiscoveryJobHandler({
        sql,
        deps: opportunityDeps,
        // Campaign = chat (phase 3) and find + email (phase 4): after a chat campaign's search,
        // tailored emails are written (and sent within the guardrails) and one report is
        // posted in that chat.
        onFinished: async ({ actor, workspaceId, campaignId, outcome }) => {
          await afterCampaignSearch(
            { sql, ai, gmailConfigured: gmailRuntime !== null, logger },
            { actor, workspaceId, campaignId, outcome },
          );
        },
      }),
    );
    handlers.push(createApprovalExecutionJobHandler({ sql, gmail: () => gmailRuntime }));
    // Phase 4: every active chat campaign searches (and emails) about once a day.
    startScheduler = () => {
      const tick = () =>
        scheduleDueCampaignRuns(sql)
          .then((count) => count && logger.info('daily campaign runs queued', { count }))
          .catch((err: unknown) => logger.warn('daily campaign runs not queued', { err }));
      setTimeout(() => void tick(), 60_000).unref();
      const timer = setInterval(() => void tick(), 60 * 60 * 1000);
      timer.unref();
      return () => clearInterval(timer);
    };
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
    // Extend leases well before they expire (three heartbeats per lease).
    heartbeatIntervalMs: Math.floor((leaseSeconds * 1000) / 3),
  });

  if (process.argv.includes('--once')) {
    await worker.recover();
    const started = await worker.tick();
    logger.info('single poll complete', { jobsStarted: started });
    await worker.stop();
    await closeSql();
    return 0;
  }

  const api = startApiServer({ port: env.PORT, handler: createDefaultApiApp(), logger });
  api.once('listening', () => logger.info('api listening', { port: env.PORT }));
  api.once('error', (err) => {
    logger.fatal('api server failed to start', { err });
    process.exit(1);
  });

  const stopScheduler = startScheduler ? startScheduler() : () => undefined;
  const shutdown = async (signal: string) => {
    logger.info('shutdown requested', { signal });
    stopScheduler();
    // Stop taking new HTTP requests; in-flight ones finish while the worker drains.
    const apiClosed = new Promise((resolve) => api.close(() => resolve(undefined)));
    const drained = await worker.stop();
    await Promise.race([apiClosed, new Promise((r) => setTimeout(r, 5_000))]);
    await closeSql();
    logger.info('service stopped', { drained });
    process.exit(drained ? 0 : 1);
  };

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
