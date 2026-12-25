/**
 * Runs against a real, THROWAWAY Postgres only when TEST_DATABASE_URL is set
 * (the CI Postgres service container). Never point this at a real project:
 * it applies migrations.
 */
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createSqlClient, type Sql } from './client';
import { checkDatabase } from './health';
import { appliedVersions, loadMigrations, runMigrations } from './migrations';
import { sqlProbe } from './probe';

const url = process.env.TEST_DATABASE_URL;
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

describe.skipIf(!url)('database integration (TEST_DATABASE_URL)', () => {
  let sql: Sql;

  beforeAll(async () => {
    sql = createSqlClient({ url: url!, ssl: 'disable', max: 2, applicationName: 'zuilt-test' });
    await sql.unsafe(await readFile(path.join(root, 'supabase/ci/bootstrap.sql'), 'utf8'));
  });

  afterAll(async () => {
    await sql?.end({ timeout: 5 });
  });

  it('applies all migrations and is idempotent on re-run', async () => {
    const migrations = await loadMigrations(path.join(root, 'supabase/migrations'));
    await runMigrations(sql, migrations);
    const second = await runMigrations(sql, migrations);
    expect(second.applied).toEqual([]);
    expect(second.skipped).toEqual(migrations.map((m) => m.version));
    const applied = await appliedVersions(sql);
    for (const m of migrations) expect(applied.has(m.version)).toBe(true);
  });

  it('refuses a migration whose content changed after being applied', async () => {
    const migrations = await loadMigrations(path.join(root, 'supabase/migrations'));
    const tampered = migrations.map((m, i) => (i === 0 ? { ...m, sql: `${m.sql}\n-- edited` } : m));
    await expect(runMigrations(sql, tampered)).rejects.toThrow(/changed after it was applied/);
  });

  it('creates the foundation objects', async () => {
    const [row] = await sql<{ fn: string | null; schema: string | null }[]>`
      select to_regprocedure('private.set_updated_at()')::text as fn,
             (select nspname from pg_namespace where nspname = 'private') as schema
    `;
    expect(row).toEqual({ fn: 'private.set_updated_at()', schema: 'private' });
  });

  it('every table in the public schema has RLS enabled', async () => {
    // Guard for later milestones: a product table without RLS fails CI.
    const rows = await sql<{ table: string }[]>`
      select c.relname as table
      from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relkind in ('r', 'p') and not c.relrowsecurity
    `;
    expect(rows.map((r) => r.table)).toEqual([]);
  });

  it('health probe reports up with the latest migration', async () => {
    const migrations = await loadMigrations(path.join(root, 'supabase/migrations'));
    const result = await checkDatabase(sqlProbe(sql), { timeoutMs: 2_000 });
    expect(result).toMatchObject({ status: 'up', migration: migrations.at(-1)?.version });
  });
});
