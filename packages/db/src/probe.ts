import type { Sql } from './client';
import type { DatabaseProbe } from './health';

/** A DatabaseProbe backed by a real Postgres connection. */
export function sqlProbe(sql: Sql): DatabaseProbe {
  return {
    async ping() {
      await sql`select 1 as ok`;
    },
    async latestMigration() {
      // Postgres resolves relations at parse time, so check existence first.
      const [exists] = await sql<{ present: boolean }[]>`
        select to_regclass('supabase_migrations.schema_migrations') is not null as present
      `;
      if (!exists?.present) return null;
      const [row] = await sql<{ version: string | null }[]>`
        select max(version) as version from supabase_migrations.schema_migrations
      `;
      return row?.version ?? null;
    },
  };
}
