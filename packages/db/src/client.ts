import postgres from 'postgres';
import { isDatabaseConfigured, type ServerEnv } from '@zuilt/config';
import { ConfigError } from '@zuilt/errors';

export type Sql = postgres.Sql;

export interface DbClientOptions {
  url: string;
  ssl: ServerEnv['DATABASE_SSL'];
  max: number;
  /** Application name reported to Postgres (shows up in pg_stat_activity). */
  applicationName?: string;
  connectTimeoutSeconds?: number;
}

/**
 * Create a server-side Postgres client.
 *
 * This is a privileged, server-only connection (it bypasses RLS when the role does).
 * Request-scoped, RLS-enforced access for signed-in users arrives in M2 through the
 * Supabase client with the user's JWT; see docs/architecture.md.
 */
export function createSqlClient(options: DbClientOptions): Sql {
  return postgres(options.url, {
    max: options.max,
    ssl: options.ssl === 'disable' ? false : options.ssl,
    connect_timeout: options.connectTimeoutSeconds ?? 10,
    idle_timeout: 30,
    // Supabase's transaction pooler (port 6543) does not support prepared statements.
    prepare: false,
    onnotice: () => {},
    connection: { application_name: options.applicationName ?? 'zuilt' },
  });
}

export function sqlOptionsFromEnv(env: ServerEnv, applicationName?: string): DbClientOptions {
  if (!isDatabaseConfigured(env)) {
    throw new ConfigError('DATABASE_URL is not set; the database is not configured.');
  }
  return {
    url: env.DATABASE_URL,
    ssl: env.DATABASE_SSL,
    max: env.DATABASE_POOL_MAX,
    ...(applicationName ? { applicationName } : {}),
  };
}

let shared: Sql | undefined;

/** Process-wide shared client. Throws ConfigError when DATABASE_URL is missing. */
export function getSql(env: ServerEnv, applicationName?: string): Sql {
  shared ??= createSqlClient(sqlOptionsFromEnv(env, applicationName));
  return shared;
}

export async function closeSql(timeoutSeconds = 5): Promise<void> {
  if (!shared) return;
  const client = shared;
  shared = undefined;
  await client.end({ timeout: timeoutSeconds });
}
