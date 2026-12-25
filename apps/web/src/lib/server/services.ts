import 'server-only';
import type { ServerEnv } from '@zuilt/config';
import { getSql, type Sql } from '@zuilt/db';
import type { Logger } from '@zuilt/logger';
import { createSupabaseAuthGateway, supabaseAuthConfig } from '@/lib/auth/supabase-gateway';
import type { AuthGateway } from '@/lib/auth/types';
import type { CookieAdapter } from '@/lib/http/cookies';
import { serverEnv, serverLogger } from './runtime';

/**
 * Everything a route or page needs from the outside world, behind one seam so
 * route tests can substitute an in-memory auth gateway and a throwaway database.
 */
export interface WebServices {
  logger(): Logger;
  env(): ServerEnv;
  /** Server Postgres connection. Throws ConfigError when DATABASE_URL is not set. */
  sql(): Sql;
  /** Request-scoped auth gateway. Throws ConfigError when Supabase is not configured. */
  auth(cookies: CookieAdapter): AuthGateway;
}

export const defaultServices: WebServices = {
  logger: serverLogger,
  env: serverEnv,
  sql: () => getSql(serverEnv(), 'zuilt-web'),
  auth: (cookies) => createSupabaseAuthGateway(supabaseAuthConfig(serverEnv()), cookies),
};
