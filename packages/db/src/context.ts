import type postgres from 'postgres';
import type { Sql } from './client';

/**
 * RLS-scoped database access for request handlers.
 *
 * Supabase's Data API enforces Row Level Security by running each request as the
 * `authenticated` (or `anon`) role with the verified JWT claims in the
 * `request.jwt.claims` setting; `auth.uid()` reads `sub` from there. We do exactly
 * the same on the server's own connection, inside one transaction:
 *
 *   begin;
 *   select set_config('request.jwt.claims', '{"sub":..., "role":"authenticated"}', true);
 *   set local role authenticated;
 *   ... queries (RLS applies; private.* helpers enforce membership/roles) ...
 *   commit;
 *
 * `set local` / `set_config(..., true)` are transaction-scoped, so nothing leaks to
 * the next user of a pooled connection (works with Supabase's transaction pooler).
 *
 * The user id MUST come from a session the server verified (Supabase Auth), never
 * from client input. The connecting role must be allowed to `set role` to
 * `authenticated`/`anon` (true for Supabase's `postgres` role and for the CI shim).
 */

export type Tx = postgres.TransactionSql;

export interface UserActor {
  /** Verified Supabase Auth user id (JWT `sub`). */
  userId: string;
  /** Email from the verified session; informational only (DB reads auth.users). */
  email?: string | null;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function scoped<T>(
  sql: Sql,
  role: 'authenticated' | 'anon',
  claims: Record<string, unknown>,
  fn: (tx: Tx) => Promise<T>,
): Promise<T> {
  const result = await sql.begin(async (tx) => {
    await tx`select set_config('request.jwt.claims', ${JSON.stringify(claims)}, true)`;
    // Role names cannot be bound parameters; `role` is one of two literals above.
    await tx.unsafe(`set local role ${role}`);
    return fn(tx);
  });
  return result as T;
}

/** Run `fn` as the signed-in user, with RLS enforced. */
export function withUserContext<T>(
  sql: Sql,
  actor: UserActor,
  fn: (tx: Tx) => Promise<T>,
): Promise<T> {
  if (!UUID.test(actor.userId)) {
    return Promise.reject(new Error('withUserContext: actor.userId must be a UUID'));
  }
  return scoped(
    sql,
    'authenticated',
    { sub: actor.userId, role: 'authenticated', ...(actor.email ? { email: actor.email } : {}) },
    fn,
  );
}

/** Run `fn` as an anonymous visitor (RLS enforced, no user). */
export function withAnonContext<T>(sql: Sql, fn: (tx: Tx) => Promise<T>): Promise<T> {
  return scoped(sql, 'anon', { role: 'anon' }, fn);
}
