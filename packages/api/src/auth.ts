import { createHash } from 'node:crypto';
import { createClient, type AuthError, type User } from '@supabase/supabase-js';
import type { ServerEnv } from '@zuilt/config';
import { AppError, ConfigError } from '@zuilt/errors';

/**
 * Authentication boundary of the backend API.
 *
 * The web app (Vercel) keeps the Supabase session in its own cookies and sends the
 * session's access token on every API call as `Authorization: Bearer <token>`. The
 * API never trusts the token's contents: identity is established with
 * `auth.getUser(token)`, which validates the token with the Supabase Auth server.
 * Only the public anon key is used; the service-role key is never read here.
 */

export interface SessionUser {
  /** Supabase Auth user id (auth.users.id). */
  id: string;
  email: string | null;
  emailConfirmed: boolean;
}

export interface AuthGateway {
  /** The user the bearer token belongs to, verified with the Auth server; null when absent/invalid. */
  getUser(): Promise<SessionUser | null>;
  /**
   * The request's access token, for calling Supabase services (Storage) AS the user so
   * their RLS policies apply. Call only after getUser() verified it. Never logged.
   */
  getAccessToken(): Promise<string | null>;
}

export interface SupabaseAuthConfig {
  url: string;
  anonKey: string;
}

export function supabaseAuthConfig(env: ServerEnv): SupabaseAuthConfig {
  if (!env.NEXT_PUBLIC_SUPABASE_URL || !env.NEXT_PUBLIC_SUPABASE_ANON_KEY) {
    throw new ConfigError(
      'Supabase Auth is not configured: set NEXT_PUBLIC_SUPABASE_URL and NEXT_PUBLIC_SUPABASE_ANON_KEY.',
    );
  }
  return { url: env.NEXT_PUBLIC_SUPABASE_URL, anonKey: env.NEXT_PUBLIC_SUPABASE_ANON_KEY };
}

const MAX_TOKEN_LENGTH = 8192;
const BEARER = /^Bearer[ ]+([A-Za-z0-9._~+/-]+=*)$/i;

/** The bearer token of a request, or null when the header is missing or malformed. */
export function bearerToken(request: Request): string | null {
  const header = request.headers.get('authorization');
  if (!header || header.length > MAX_TOKEN_LENGTH + 16) return null;
  const match = BEARER.exec(header.trim());
  return match?.[1] ?? null;
}

export function toSessionUser(user: User): SessionUser {
  return {
    id: user.id,
    email: user.email ?? null,
    emailConfirmed: Boolean(user.email_confirmed_at),
  };
}

/** The part of the Supabase Auth client the gateway uses (a seam for tests). */
export interface TokenVerifier {
  getUser(
    token: string,
  ): Promise<
    | { data: { user: User | null }; error: AuthError | null }
    | { data: { user: null }; error: AuthError }
  >;
}

const verifiers = new Map<string, TokenVerifier>();

/** One stateless Supabase Auth client per process (no session storage, no refresh). */
export function supabaseTokenVerifier(config: SupabaseAuthConfig): TokenVerifier {
  const key = `${config.url}\n${config.anonKey}`;
  let verifier = verifiers.get(key);
  if (!verifier) {
    const client = createClient(config.url, config.anonKey, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    });
    verifier = cachingVerifier((token) => client.auth.getUser(token));
    verifiers.set(key, verifier);
  }
  return verifier;
}

/** How long a token the Auth server accepted is trusted without asking again. */
export const VERIFIED_TOKEN_TTL_MS = 60_000;
const MAX_CACHED_TOKENS = 5_000;

/** The token's own expiry (ms), read only to bound the cache; the token was verified. */
function tokenExpiry(token: string): number | null {
  try {
    const payload = JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString());
    return typeof payload.exp === 'number' ? payload.exp * 1000 : null;
  } catch {
    return null;
  }
}

/**
 * Remember accepted tokens for a minute (keyed by a hash, never the token itself), so a
 * page that makes several API calls verifies its token with the Auth server once, not on
 * every call. Refusals and errors are never cached. Trade-off: a token revoked on the
 * Auth server keeps working here for at most VERIFIED_TOKEN_TTL_MS.
 */
export function cachingVerifier(
  getUser: TokenVerifier['getUser'],
  now: () => number = Date.now,
): TokenVerifier {
  const cache = new Map<string, { user: User; until: number }>();
  return {
    async getUser(token) {
      const key = createHash('sha256').update(token).digest('hex');
      const hit = cache.get(key);
      if (hit && hit.until > now()) return { data: { user: hit.user }, error: null };
      cache.delete(key);
      const result = await getUser(token);
      if (!result.error && result.data.user) {
        const exp = tokenExpiry(token);
        const until = Math.min(now() + VERIFIED_TOKEN_TTL_MS, exp ?? Infinity);
        if (until > now()) {
          if (cache.size >= MAX_CACHED_TOKENS) cache.delete(cache.keys().next().value!);
          cache.set(key, { user: result.data.user, until });
        }
      }
      return result;
    },
  };
}

/** Bearer-token gateway for one request. getUser() runs at most once per request. */
export function createBearerAuthGateway(verifier: TokenVerifier, request: Request): AuthGateway {
  const token = bearerToken(request);
  let verified: Promise<SessionUser | null> | undefined;

  const getUser = () => {
    verified ??= (async () => {
      if (!token) return null;
      const { data, error } = await verifier.getUser(token);
      if (error) {
        // An expired, revoked or forged token: treat as signed out (401).
        if (error.name === 'AuthSessionMissingError') return null;
        if (typeof error.status === 'number' && error.status >= 400 && error.status < 500) {
          if (error.status === 429) {
            throw new AppError('RATE_LIMITED', 'Too many requests. Please wait a moment.', {
              details: { reason: 'rate_limited' },
            });
          }
          return null;
        }
        // Network failures and 5xx: not exposed to clients.
        throw new AppError('UPSTREAM_ERROR', undefined, { cause: error, expose: false });
      }
      return data.user ? toSessionUser(data.user) : null;
    })();
    return verified;
  };

  return {
    getUser,
    async getAccessToken() {
      return (await getUser()) ? token : null;
    },
  };
}
