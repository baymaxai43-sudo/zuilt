import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import type { Sql } from './client';

/**
 * SQL migration runner compatible with the Supabase CLI.
 *
 * - Migrations live in supabase/migrations as `<14-digit timestamp>_<snake_name>.sql`,
 *   exactly the layout `supabase migration new` produces.
 * - Applied versions are recorded in `supabase_migrations.schema_migrations`
 *   (the table the Supabase CLI uses), so `supabase db push` and this runner agree
 *   on what has been applied and never re-apply each other's work.
 * - Each migration runs in its own transaction; a session advisory lock prevents
 *   two runners (e.g. two deploys) from migrating concurrently.
 * - Migrations are forward-only. Changing an applied file is detected and refused.
 */

export const MIGRATION_FILE_PATTERN = /^(\d{14})_([a-z0-9_]+)\.sql$/;

/** Arbitrary constant used as the advisory-lock key for migrations. */
const MIGRATION_LOCK_KEY = 72_910_431;

export interface MigrationFile {
  version: string;
  name: string;
  filename: string;
  sql: string;
}

export function parseMigrationFilename(filename: string): { version: string; name: string } | null {
  const match = MIGRATION_FILE_PATTERN.exec(filename);
  if (!match?.[1] || !match[2]) return null;
  return { version: match[1], name: match[2] };
}

/** Read, validate and order migration files. Throws on malformed names or duplicate versions. */
export async function loadMigrations(dir: string): Promise<MigrationFile[]> {
  const entries = (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort();
  const seen = new Set<string>();
  const files: MigrationFile[] = [];
  for (const filename of entries) {
    const parsed = parseMigrationFilename(filename);
    if (!parsed) {
      throw new Error(
        `Invalid migration filename "${filename}". Expected <YYYYMMDDHHMMSS>_<snake_case_name>.sql`,
      );
    }
    if (seen.has(parsed.version)) throw new Error(`Duplicate migration version ${parsed.version}`);
    seen.add(parsed.version);
    files.push({ ...parsed, filename, sql: await readFile(path.join(dir, filename), 'utf8') });
  }
  return files;
}

export interface MigrationResult {
  applied: string[];
  skipped: string[];
}

export interface MigrateOptions {
  log?: (msg: string, fields?: Record<string, unknown>) => void;
}

async function ensureHistoryTable(sql: Sql): Promise<void> {
  await sql.unsafe(`
    create schema if not exists supabase_migrations;
    create table if not exists supabase_migrations.schema_migrations (
      version text primary key,
      statements text[],
      name text
    );
  `);
}

export async function appliedVersions(sql: Sql): Promise<Map<string, string[] | null>> {
  const rows = await sql<{ version: string; statements: string[] | null }[]>`
    select version, statements from supabase_migrations.schema_migrations order by version
  `;
  return new Map(rows.map((r) => [r.version, r.statements]));
}

export async function runMigrations(
  sql: Sql,
  migrations: MigrationFile[],
  options: MigrateOptions = {},
): Promise<MigrationResult> {
  const log = options.log ?? (() => {});
  const result: MigrationResult = { applied: [], skipped: [] };

  // Advisory locks are per-session, so pin one connection for the whole run.
  const conn = await sql.reserve();
  try {
    await conn`select pg_advisory_lock(${MIGRATION_LOCK_KEY})`;
    try {
      await ensureHistoryTable(conn);
      const applied = await appliedVersions(conn);

      for (const migration of migrations) {
        const previous = applied.get(migration.version);
        if (previous !== undefined) {
          // We store the whole file as a single statement; refuse edited history.
          if (previous && previous.length === 1 && previous[0] !== migration.sql) {
            throw new Error(
              `Migration ${migration.filename} was changed after it was applied. Create a new migration instead.`,
            );
          }
          result.skipped.push(migration.version);
          continue;
        }
        log('applying migration', { version: migration.version, name: migration.name });
        // Reserved connections have no begin() helper; drive the transaction explicitly.
        await conn`begin`;
        try {
          await conn.unsafe(migration.sql);
          await conn`
            insert into supabase_migrations.schema_migrations (version, name, statements)
            values (${migration.version}, ${migration.name}, ${[migration.sql]})
          `;
          await conn`commit`;
        } catch (error) {
          await conn`rollback`;
          throw new Error(`Migration ${migration.filename} failed and was rolled back`, {
            cause: error,
          });
        }
        result.applied.push(migration.version);
      }
    } finally {
      await conn`select pg_advisory_unlock(${MIGRATION_LOCK_KEY})`;
    }
  } finally {
    conn.release();
  }
  return result;
}
