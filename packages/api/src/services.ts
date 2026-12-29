import { getAiProvider, type AiProvider } from '@zuilt/ai';
import { corsAllowedOrigins, type ServerEnv } from '@zuilt/config';
import {
  CV_BUCKET,
  FirecrawlAdapter,
  SupabaseCvStorage,
  type CvStorage,
  type PortfolioFetchDeps,
} from '@zuilt/identity';
import { getSql, type Sql } from '@zuilt/db';
import { gmailRuntimeFromEnv, type GmailRuntime } from '@zuilt/integrations';
import type { Logger } from '@zuilt/logger';
import {
  createBearerAuthGateway,
  supabaseAuthConfig,
  supabaseTokenVerifier,
  type AuthGateway,
} from './auth';
import { serverEnv, serverLogger } from './runtime';

/**
 * Everything a route needs from the outside world, behind one seam so route tests can
 * substitute an in-memory auth gateway and a throwaway database.
 */
export interface ApiServices {
  logger(): Logger;
  env(): ServerEnv;
  /** Server Postgres connection. Throws ConfigError when DATABASE_URL is not set. */
  sql(): Sql;
  /** Request-scoped auth gateway (bearer token). Throws ConfigError when Supabase is not configured. */
  auth(request: Request): AuthGateway;
  /** M4 adapters: AI provider (Gemini only), portfolio fetching, CV storage as the user. */
  identity(): IdentityAdapters;
  /** Browser origins allowed to call the API (CORS_ALLOWED_ORIGINS). */
  allowedOrigins(): string[];
  /**
   * M10: the Gmail runtime (Google OAuth client, Gmail sender, token cipher), or null when
   * GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET / GOOGLE_OAUTH_REDIRECT_URI / ENCRYPTION_KEY
   * are missing or unusable ("not configured"). Optional so older test doubles still fit.
   */
  gmail?(): GmailRuntime | null;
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

let gmailRuntime: { value: GmailRuntime | null } | undefined;

export const defaultServices: ApiServices = {
  logger: serverLogger,
  env: serverEnv,
  sql: () => getSql(serverEnv(), 'zuilt-api'),
  auth: (request) =>
    createBearerAuthGateway(supabaseTokenVerifier(supabaseAuthConfig(serverEnv())), request),
  identity: () => identityAdaptersFromEnv(serverEnv()),
  allowedOrigins: () => corsAllowedOrigins(serverEnv()),
  gmail: () => (gmailRuntime ??= { value: gmailRuntimeFromEnv(serverEnv()) }).value,
};
