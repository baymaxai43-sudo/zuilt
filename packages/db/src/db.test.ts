import { mkdtemp, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { checkDatabase, type DatabaseProbe } from './health';
import { loadMigrations, parseMigrationFilename } from './migrations';

const repoMigrations = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../supabase/migrations',
);

describe('migration files', () => {
  it('parses Supabase-style filenames', () => {
    expect(parseMigrationFilename('20261225000000_foundation.sql')).toEqual({
      version: '20261225000000',
      name: 'foundation',
    });
    expect(parseMigrationFilename('1_foundation.sql')).toBeNull();
    expect(parseMigrationFilename('20261225000000-Foundation.sql')).toBeNull();
  });

  it('repository migrations are well-formed, ordered and unique', async () => {
    const files = await loadMigrations(repoMigrations);
    expect(files.length).toBeGreaterThan(0);
    const versions = files.map((f) => f.version);
    expect([...versions].sort()).toEqual(versions);
    expect(new Set(versions).size).toBe(versions.length);
    for (const f of files) expect(f.sql.trim().length).toBeGreaterThan(0);
  });

  it('rejects malformed names and duplicate versions', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'zuilt-mig-'));
    await writeFile(path.join(dir, 'bad.sql'), 'select 1;');
    await expect(loadMigrations(dir)).rejects.toThrow(/Invalid migration filename/);

    const dup = await mkdtemp(path.join(os.tmpdir(), 'zuilt-mig-'));
    await writeFile(path.join(dup, '20260101000000_a.sql'), 'select 1;');
    await writeFile(path.join(dup, '20260101000000_b.sql'), 'select 1;');
    await expect(loadMigrations(dup)).rejects.toThrow(/Duplicate migration version/);
  });
});

describe('checkDatabase', () => {
  const okProbe: DatabaseProbe = {
    ping: async () => {},
    latestMigration: async () => '20261225000000',
  };

  it('reports not_configured when there is no probe', async () => {
    expect(await checkDatabase(null, { timeoutMs: 100 })).toEqual({ status: 'not_configured' });
  });

  it('reports up with the latest migration', async () => {
    const result = await checkDatabase(okProbe, { timeoutMs: 100 });
    expect(result).toMatchObject({ status: 'up', migration: '20261225000000' });
  });

  it('reports down (reason error) without leaking error text', async () => {
    const errors: unknown[] = [];
    const result = await checkDatabase(
      {
        ping: () => Promise.reject(new Error('password authentication failed for user "x"')),
        latestMigration: async () => null,
      },
      { timeoutMs: 100, onError: (e) => errors.push(e) },
    );
    expect(result).toMatchObject({ status: 'down', reason: 'error' });
    expect(JSON.stringify(result)).not.toContain('password');
    expect(errors).toHaveLength(1);
  });

  it('reports down (reason timeout) when the database hangs', async () => {
    const result = await checkDatabase(
      { ping: () => new Promise(() => {}), latestMigration: async () => null },
      { timeoutMs: 20 },
    );
    expect(result).toMatchObject({ status: 'down', reason: 'timeout' });
  });

  it('stays up when only the migrations table is unreadable', async () => {
    const result = await checkDatabase(
      {
        ping: async () => {},
        latestMigration: () => Promise.reject(new Error('permission denied')),
      },
      { timeoutMs: 100 },
    );
    expect(result).toMatchObject({ status: 'up', migration: null });
  });
});

describe('withUserContext', () => {
  it('refuses a non-UUID user id before touching the database', async () => {
    const { withUserContext } = await import('./context');
    const sql = new Proxy(
      {},
      {
        get: () => {
          throw new Error('must not be used');
        },
      },
    ) as never;
    await expect(
      withUserContext(sql, { userId: "x'; drop table users; --" }, async () => 1),
    ).rejects.toThrow(/must be a UUID/);
  });
});
