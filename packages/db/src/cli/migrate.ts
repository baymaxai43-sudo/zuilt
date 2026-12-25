/**
 * Apply pending SQL migrations from supabase/migrations.
 *
 *   pnpm db:migrate              # uses DATABASE_URL
 *   pnpm db:migrate --ci-shim    # vanilla Postgres only: first create the Supabase
 *                                # roles/auth stubs from supabase/ci/bootstrap.sql
 */
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { EnvValidationError, getServerEnv, isDatabaseConfigured } from '@zuilt/config';
import { createLogger, isLogLevel } from '@zuilt/logger';
import { createSqlClient, sqlOptionsFromEnv } from '../client';
import { loadMigrations, runMigrations } from '../migrations';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../../../..');
const migrationsDir = path.join(repoRoot, 'supabase', 'migrations');
const shimFile = path.join(repoRoot, 'supabase', 'ci', 'bootstrap.sql');

async function main(): Promise<number> {
  const logLevel = process.env.LOG_LEVEL;
  const logger = createLogger({
    level: isLogLevel(logLevel) ? logLevel : 'info',
    bindings: { service: 'migrate' },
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
  if (!isDatabaseConfigured(env)) {
    logger.fatal('DATABASE_URL is not set; nothing to migrate.');
    return 1;
  }

  const useShim = process.argv.includes('--ci-shim');
  if (useShim && (env.APP_ENV === 'production' || env.APP_ENV === 'staging')) {
    logger.fatal(
      '--ci-shim is only for throwaway CI/dev databases and is refused in staging/production.',
    );
    return 1;
  }

  const sql = createSqlClient({ ...sqlOptionsFromEnv(env, 'zuilt-migrate'), max: 1 });
  try {
    if (useShim) {
      logger.info('applying CI shim (Supabase roles and auth stubs)');
      await sql.unsafe(await readFile(shimFile, 'utf8'));
    }
    const migrations = await loadMigrations(migrationsDir);
    const result = await runMigrations(sql, migrations, {
      log: (msg, fields) => logger.info(msg, fields),
    });
    logger.info('migrations complete', {
      applied: result.applied,
      alreadyApplied: result.skipped.length,
      total: migrations.length,
    });
    return 0;
  } catch (error) {
    logger.fatal('migration failed', { err: error });
    return 1;
  } finally {
    await sql.end({ timeout: 5 });
  }
}

main().then(
  (code) => process.exit(code),
  (error: unknown) => {
    createLogger({ bindings: { service: 'migrate' } }).fatal('unexpected failure', { err: error });
    process.exit(1);
  },
);
