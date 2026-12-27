import { createBrowserClient } from '@supabase/ssr';
import { clientConfig } from './config';

/**
 * Browser-side helper for calling ZUILT. Data routes go to the backend API on Rumpty
 * (NEXT_PUBLIC_API_URL) with the signed-in user's Supabase access token as
 * `Authorization: Bearer <token>` and no cookies. The web app's own routes (sign-up,
 * sign-in, sign-out, the active-workspace preference) stay same-origin with cookies.
 * Returns the envelope so forms can show field errors.
 */

export interface ApiFailure {
  ok: false;
  error: {
    code: string;
    message: string;
    details?: unknown;
  };
}

export type ApiResponse<T> = { ok: true; data: T } | ApiFailure;

export type ApiInit = {
  method?: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  body?: unknown;
};

export const ACTIVE_WORKSPACE_RESPONSE_HEADER = 'x-zuilt-active-workspace';
export const ACTIVE_WORKSPACE_SESSION_PATH = '/api/session/active-workspace';

/** Routes served by the web app itself (cookies on the web origin). */
export function isWebRoute(path: string): boolean {
  return path.startsWith('/api/auth/') || path.startsWith('/api/session/');
}

export interface ApiClientDeps {
  /** Backend API base URL, or null when the client is not configured. */
  apiUrl(): string | null;
  /** The signed-in user's access token, or null when signed out. */
  accessToken(): Promise<string | null>;
  fetch: typeof fetch;
}

const NETWORK_ERROR: ApiFailure = {
  ok: false,
  error: { code: 'NETWORK_ERROR', message: 'Could not reach ZUILT. Check your connection.' },
};

export function createApiClient(deps: ApiClientDeps) {
  return async function api<T>(path: string, init: ApiInit = {}): Promise<ApiResponse<T>> {
    const local = isWebRoute(path);
    const method = init.method ?? (init.body === undefined ? 'GET' : 'POST');
    const headers: Record<string, string> =
      init.body === undefined ? {} : { 'content-type': 'application/json' };
    let url = path;
    try {
      if (!local) {
        const base = deps.apiUrl();
        if (!base) return NETWORK_ERROR;
        url = `${base}${path}`;
        const token = await deps.accessToken();
        if (token) headers.authorization = `Bearer ${token}`;
      }
      const res = await deps.fetch(url, {
        method,
        credentials: local ? 'same-origin' : 'omit',
        cache: 'no-store',
        headers,
        body: init.body === undefined ? undefined : JSON.stringify(init.body),
      });
      const json = (await res.json()) as ApiResponse<T>;
      if (!local) {
        // The API changed the active workspace (create, switch, accept, leave, delete):
        // remember it in the web app's cookie before the caller refreshes the page.
        const active = res.headers.get(ACTIVE_WORKSPACE_RESPONSE_HEADER);
        if (active !== null) {
          await deps.fetch(ACTIVE_WORKSPACE_SESSION_PATH, {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ workspaceId: active === '' ? null : active }),
          });
        }
      }
      return json;
    } catch {
      return NETWORK_ERROR;
    }
  };
}

let browserSupabase: ReturnType<typeof createBrowserClient> | null = null;

async function browserAccessToken(): Promise<string | null> {
  const config = clientConfig();
  if (!config?.supabaseUrl || !config.supabaseAnonKey) return null;
  browserSupabase ??= createBrowserClient(config.supabaseUrl, config.supabaseAnonKey);
  const { data } = await browserSupabase.auth.getSession();
  return data.session?.access_token ?? null;
}

export const api = createApiClient({
  apiUrl: () => clientConfig()?.apiUrl ?? null,
  accessToken: browserAccessToken,
  fetch: (input, init) => fetch(input, init),
});

/** First validation message for a field, from a VALIDATION_ERROR envelope. */
export function fieldError(failure: ApiFailure | null, field: string): string | undefined {
  if (!failure || failure.error.code !== 'VALIDATION_ERROR') return undefined;
  const details = failure.error.details;
  if (!Array.isArray(details)) return undefined;
  const hit = details.find(
    (d): d is { path: string; message: string } =>
      typeof d === 'object' && d !== null && (d as { path?: unknown }).path === field,
  );
  return hit?.message;
}
