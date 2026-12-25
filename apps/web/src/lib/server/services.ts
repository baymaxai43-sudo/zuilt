import 'server-only';
import { getAiProvider, type AiProvider } from '@zuilt/ai';
import type { ServerEnv } from '@zuilt/config';
import {
  CV_BUCKET,
  FirecrawlAdapter,
  SupabaseCvStorage,
  type CvStorage,
  type PortfolioFetchDeps,
} from '@zuilt/identity';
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
  /** M4 adapters: AI provider (Gemini only), portfolio fetching, CV storage as the user. */
  identity(): IdentityAdapters;
}

export interface IdentityAdapters {
  ai: AiProvider;
  portfolio: PortfolioFetchDeps;
  /** Storage acting with the user's access token; null when Supabase is not configured. */
  storage(accessToken: string | null): CvStorage | null;
}

export function identityAdaptersFromEnv(env: ServerEnv): IdentityAdapters {
  return {
    ai: getAiProvider(env),
    portfolio: {
      adapter: new FirecrawlAdapter({
        apiKey: env.FIRECRAWL_API_KEY,
        apiUrl: env.FIRECRAWL_API_URL,
      }),
    },
    storage: (accessToken) =>
      env.NEXT_PUBLIC_SUPABASE_URL && env.NEXT_PUBLIC_SUPABASE_ANON_KEY && accessToken
        ? new SupabaseCvStorage({
            supabaseUrl: env.NEXT_PUBLIC_SUPABASE_URL,
            anonKey: env.NEXT_PUBLIC_SUPABASE_ANON_KEY,
            accessToken,
            bucket: CV_BUCKET,
          })
        : null,
  };
}

export const defaultServices: WebServices = {
  logger: serverLogger,
  env: serverEnv,
  sql: () => getSql(serverEnv(), 'zuilt-web'),
  auth: (cookies) => createSupabaseAuthGateway(supabaseAuthConfig(serverEnv()), cookies),
  identity: () => identityAdaptersFromEnv(serverEnv()),
};

/** What this deployment can do for M4 (booleans only; for pages). */
export function identityCapabilities(env: ServerEnv) {
  const adapters = identityAdaptersFromEnv(env);
  return {
    cvStorage: Boolean(env.NEXT_PUBLIC_SUPABASE_URL && env.NEXT_PUBLIC_SUPABASE_ANON_KEY),
    cvExtraction: adapters.ai.isConfigured(),
    portfolioFetch: adapters.portfolio.adapter.isConfigured(),
  };
}
