/**
 * Test-only helpers. Import from `@zuilt/db/testing`; never from application code.
 *
 * `createTestDatabase(baseUrl)` creates a uniquely named, THROWAWAY database on the
 * server behind `baseUrl` (the CI Postgres service container or a local Postgres),
 * applies the CI shim and every migration, and returns a client plus `drop()`.
 * Each test suite gets its own database, so suites can run in parallel without
 * sharing rows.
 */
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSqlClient, type Sql } from './client';
import { loadMigrations, runMigrations } from './migrations';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

export const MIGRATIONS_DIR = path.join(repoRoot, 'supabase', 'migrations');
export const CI_SHIM_FILE = path.join(repoRoot, 'supabase', 'ci', 'bootstrap.sql');

export interface TestDatabase {
  url: string;
  sql: Sql;
  drop(): Promise<void>;
}

function withDatabase(url: string, database: string): string {
  const u = new URL(url);
  u.pathname = `/${database}`;
  return u.toString();
}

export async function createTestDatabase(baseUrl: string, label = 'test'): Promise<TestDatabase> {
  const name = `zuilt_${label.replace(/[^a-z0-9_]/gi, '').toLowerCase()}_${randomBytes(4).toString('hex')}`;
  const admin = createSqlClient({ url: baseUrl, ssl: 'disable', max: 1 });
  try {
    await admin.unsafe(`create database ${name}`);
  } finally {
    await admin.end({ timeout: 5 });
  }

  const url = withDatabase(baseUrl, name);
  const sql = createSqlClient({ url, ssl: 'disable', max: 4, applicationName: 'zuilt-test' });
  const shim = await readFile(CI_SHIM_FILE, 'utf8');
  for (let attempt = 1; ; attempt++) {
    try {
      await sql.unsafe(shim);
      break;
    } catch (error) {
      // The shim is idempotent, but two suites creating the same cluster-wide role at
      // the same moment can race (duplicate key). Retry.
      if (attempt >= 5) throw error;
      await new Promise((r) => setTimeout(r, 100 * attempt));
    }
  }
  await runMigrations(sql, await loadMigrations(MIGRATIONS_DIR));

  return {
    url,
    sql,
    async drop() {
      await sql.end({ timeout: 5 });
      const cleanup = createSqlClient({ url: baseUrl, ssl: 'disable', max: 1 });
      try {
        await cleanup.unsafe(`drop database if exists ${name} with (force)`);
      } finally {
        await cleanup.end({ timeout: 5 });
      }
    },
  };
}

export interface TestAuthUser {
  id: string;
  email: string;
}

/**
 * Insert a user into the (shimmed) auth.users table, as Supabase Auth would on sign-up.
 * Triggers create the matching public.users and public.user_profiles rows.
 */
export async function insertAuthUser(
  sql: Sql,
  input: { email: string; confirmed?: boolean; displayName?: string; id?: string },
): Promise<TestAuthUser> {
  const id = input.id ?? crypto.randomUUID();
  const meta = input.displayName ? { display_name: input.displayName } : {};
  await sql`
    insert into auth.users (id, email, email_confirmed_at, raw_user_meta_data)
    values (${id}, ${input.email}, ${input.confirmed === false ? null : new Date()}, ${sql.json(meta)})
  `;
  return { id, email: input.email };
}
