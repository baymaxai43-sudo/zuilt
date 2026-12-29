import {
  APP_VERSION,
  configurationStatus,
  getServerEnv,
  gmailConfiguration,
  CURRENT_MILESTONE,
  isDatabaseConfigured,
  type ServerEnv,
} from '@zuilt/config';
import { checkDatabase, getSql, sqlProbe, type DatabaseCheck, type DatabaseProbe } from '@zuilt/db';
import type { Logger } from '@zuilt/logger';
import type { ApiResult } from './handler';

export type HealthStatus = 'ok' | 'degraded' | 'unhealthy';

export interface HealthReport {
  status: HealthStatus;
  service: 'zuilt-api';
  version: string;
  milestone: string;
  environment: ServerEnv['APP_ENV'];
  time: string;
  uptimeSeconds: number;
  checks: {
    app: { status: 'up' };
    database: DatabaseCheck;
  };
  /**
   * Whether each external integration can run (booleans only, never values). Reported in
   * every environment, production included, so the operator can confirm a configuration.
   */
  integrations: { gmail: { configured: boolean } };
  /** Which integrations are configured (booleans only). Omitted in production. */
  configuration?: ReturnType<typeof configurationStatus>;
}

export interface HealthDeps {
  env: () => ServerEnv;
  probe: (env: ServerEnv) => DatabaseProbe | null;
  now?: () => Date;
  uptimeSeconds?: () => number;
}

export const defaultHealthDeps: HealthDeps = {
  env: getServerEnv,
  probe: (env) => (isDatabaseConfigured(env) ? sqlProbe(getSql(env, 'zuilt-api')) : null),
};

/**
 * Liveness + readiness.
 *  - database up            → 200, status "ok"
 *  - DATABASE_URL not set   → 200, status "degraded" (app is alive, DB not configured)
 *  - database down/timeout  → 503, status "unhealthy"
 * Invalid env throws EnvValidationError → 500 CONFIG_ERROR envelope (no values exposed).
 */
export async function buildHealthReport(
  deps: HealthDeps,
  logger: Logger,
): Promise<ApiResult<HealthReport>> {
  const env = deps.env();
  const database = await checkDatabase(deps.probe(env), {
    timeoutMs: env.HEALTH_DB_TIMEOUT_MS,
    onError: (err) => logger.warn('database health check failed', { err }),
  });

  const status: HealthStatus =
    database.status === 'up'
      ? 'ok'
      : database.status === 'not_configured'
        ? 'degraded'
        : 'unhealthy';

  const report: HealthReport = {
    status,
    service: 'zuilt-api',
    version: APP_VERSION,
    milestone: CURRENT_MILESTONE,
    environment: env.APP_ENV,
    time: (deps.now?.() ?? new Date()).toISOString(),
    uptimeSeconds: Math.round(deps.uptimeSeconds?.() ?? process.uptime()),
    checks: { app: { status: 'up' }, database },
    integrations: { gmail: { configured: gmailConfiguration(env).status === 'configured' } },
  };
  if (env.APP_ENV !== 'production') report.configuration = configurationStatus(env);

  return { data: report, status: status === 'unhealthy' ? 503 : 200 };
}
