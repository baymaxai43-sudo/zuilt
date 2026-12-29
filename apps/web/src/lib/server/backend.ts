import 'server-only';
import { cache } from 'react';
import { cookies } from 'next/headers';
import { AppError, ERROR_CODES, type AppErrorOptions, type ErrorCode } from '@zuilt/errors';
import { createSupabaseAuthGateway, supabaseAuthConfig } from '@/lib/auth/supabase-gateway';
import type { ApiResponse } from '@/lib/client/api';
import type { CookieAdapter } from '@/lib/http/cookies';
import { serverLogger, webEnv } from './runtime';
import { ACTIVE_WORKSPACE_COOKIE, ACTIVE_WORKSPACE_REQUEST_HEADER } from './session';

/**
 * Server Component access to the backend API on Rumpty. The web app has no database:
 * pages read through the API with the signed-in user's Supabase access token (from
 * the session cookies the proxy keeps fresh) and the active-workspace preference.
 * The API verifies the token with Supabase and checks membership on every call.
 */

/** What this deployment can do for CVs and portfolio links (booleans only, from the API). */
export interface IdentityCapabilities {
  cvStorage: boolean;
  cvExtraction: boolean;
  portfolioFetch: boolean;
}

export interface BackendSession {
  /** The Supabase access token, or null when signed out. Never logged or rendered. */
  token: string | null;
  /** The active-workspace preference cookie (validated by the API). */
  workspaceId: string | undefined;
}

/** Cookie adapter for Server Components: reads work; writes are ignored (the proxy refreshes). */
async function serverComponentCookies(): Promise<{
  adapter: CookieAdapter;
  get: (n: string) => string | undefined;
}> {
  const store = await cookies();
  return {
    get: (name) => store.get(name)?.value,
    adapter: {
      getAll: () => store.getAll().map(({ name, value }) => ({ name, value })),
      setAll: (list) => {
        try {
          for (const c of list)
            store.set(c.name, c.value, c.options as Parameters<typeof store.set>[2]);
        } catch {
          // Server Components cannot set cookies; proxy.ts refreshes the session.
        }
      },
    },
  };
}

/** The request's session for API calls. Throws ConfigError when Supabase is not configured. */
export const backendSession = cache(async (): Promise<BackendSession> => {
  const { adapter, get } = await serverComponentCookies();
  const gateway = createSupabaseAuthGateway(supabaseAuthConfig(webEnv()), adapter);
  return { token: await gateway.getAccessToken(), workspaceId: get(ACTIVE_WORKSPACE_COOKIE) };
});

/** Rebuild a typed AppError from an API error envelope. */
export function errorFromEnvelope(failure: Extract<ApiResponse<unknown>, { ok: false }>): AppError {
  const code = (
    failure.error.code in ERROR_CODES ? failure.error.code : 'UPSTREAM_ERROR'
  ) as ErrorCode;
  return new AppError(code, failure.error.message, {
    details: failure.error.details as AppErrorOptions['details'],
  });
}

export interface BackendCallOptions {
  method?: 'GET' | 'POST';
  body?: unknown;
  session?: BackendSession;
  /** Give up after this long (ms); the call then fails as UPSTREAM_ERROR. Default 15 s. */
  timeoutMs?: number;
}

/** Default time a page waits for one API call. */
export const BACKEND_TIMEOUT_MS = 15_000;

/** One API call from the server. Returns the envelope; network failures become UPSTREAM_ERROR. */
export async function backendCall<T>(
  path: string,
  options: BackendCallOptions = {},
): Promise<ApiResponse<T>> {
  const env = webEnv();
  const session = options.session ?? (await backendSession());
  const headers: Record<string, string> = { accept: 'application/json' };
  if (session.token) headers.authorization = `Bearer ${session.token}`;
  if (session.workspaceId) headers[ACTIVE_WORKSPACE_REQUEST_HEADER] = session.workspaceId;
  if (options.body !== undefined) headers['content-type'] = 'application/json';
  let res: Response;
  try {
    res = await fetch(new URL(path, env.NEXT_PUBLIC_API_URL), {
      method: options.method ?? (options.body === undefined ? 'GET' : 'POST'),
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      cache: 'no-store',
      signal: AbortSignal.timeout(options.timeoutMs ?? BACKEND_TIMEOUT_MS),
    });
  } catch (error) {
    serverLogger().error('backend API unreachable', { path, err: error });
    throw new AppError('UPSTREAM_ERROR', 'The ZUILT API could not be reached.', {
      cause: error,
      expose: false,
    });
  }
  try {
    return (await res.json()) as ApiResponse<T>;
  } catch (error) {
    serverLogger().error('backend API returned a non-JSON response', {
      path,
      status: res.status,
      err: error,
    });
    throw new AppError('UPSTREAM_ERROR', undefined, { cause: error, expose: false });
  }
}

/** GET (or POST) data from the API, throwing the typed AppError on failure. */
export async function backendData<T>(path: string, options: BackendCallOptions = {}): Promise<T> {
  const res = await backendCall<T>(path, options);
  if (!res.ok) throw errorFromEnvelope(res);
  return res.data;
}
