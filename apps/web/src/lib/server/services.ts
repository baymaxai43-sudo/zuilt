import 'server-only';
import type { WebEnv } from '@zuilt/config';
import type { Logger } from '@zuilt/logger';
import { createSupabaseAuthGateway, supabaseAuthConfig } from '@/lib/auth/supabase-gateway';
import type { AuthGateway } from '@/lib/auth/types';
import type { CookieAdapter } from '@/lib/http/cookies';
import { serverLogger, webEnv } from './runtime';

/**
 * What the web app's own routes (sign-up/in/out, email links, the active-workspace
 * preference) need, behind one seam so tests can substitute an in-memory auth gateway.
 * There is no database here: data routes are in the backend API on Rumpty.
 */
export interface WebServices {
  logger(): Logger;
  env(): WebEnv;
  /** Request-scoped Supabase session (cookies). Throws ConfigError when Supabase is not configured. */
  auth(cookies: CookieAdapter): AuthGateway;
}

export const defaultServices: WebServices = {
  logger: serverLogger,
  env: webEnv,
  auth: (cookies) => createSupabaseAuthGateway(supabaseAuthConfig(webEnv()), cookies),
};
