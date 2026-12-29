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

// ---------------------------------------------------------------------------
// Streaming (server-sent events)
// ---------------------------------------------------------------------------

export interface StreamEvent {
  event: string;
  data: Record<string, unknown>;
}

/** Incremental parser for a text/event-stream body (pure; unit-tested). */
export class SseParser {
  #buffer = '';

  push(chunk: string): StreamEvent[] {
    this.#buffer += chunk.replace(/\r\n/g, '\n');
    const events: StreamEvent[] = [];
    let index: number;
    while ((index = this.#buffer.indexOf('\n\n')) >= 0) {
      const block = this.#buffer.slice(0, index);
      this.#buffer = this.#buffer.slice(index + 2);
      let event = 'message';
      const data: string[] = [];
      for (const line of block.split('\n')) {
        if (line.startsWith(':')) continue; // keep-alive comment
        if (line.startsWith('event:')) event = line.slice(6).trim();
        else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
      }
      if (data.length === 0) continue;
      try {
        const parsed: unknown = JSON.parse(data.join('\n'));
        if (typeof parsed === 'object' && parsed !== null) {
          events.push({ event, data: parsed as Record<string, unknown> });
        }
      } catch {
        // ignore a malformed event rather than break the whole reply
      }
    }
    return events;
  }
}

/**
 * Outcome of a streamed request:
 *  - `ok`: the stream ended (or the caller aborted it: `aborted`)
 *  - an error envelope the API answered before streaming (429, 404, validation…)
 *  - `fallback`: streaming is not possible from here (no stream support, network) —
 *    the caller should use the non-streaming route instead
 *  - `interrupted`: the connection dropped mid-reply (the server stops the turn)
 */
export type StreamOutcome =
  | { ok: true; aborted?: boolean }
  | ApiFailure
  | { ok: false; fallback: true }
  | { ok: false; interrupted: true };

export function createStreamClient(deps: ApiClientDeps) {
  return async function streamApi(
    path: string,
    body: unknown,
    opts: { signal?: AbortSignal; onEvent: (event: StreamEvent) => void },
  ): Promise<StreamOutcome> {
    const base = deps.apiUrl();
    if (!base) return NETWORK_ERROR;
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      accept: 'text/event-stream',
    };
    let response: Response;
    try {
      const token = await deps.accessToken();
      if (token) headers.authorization = `Bearer ${token}`;
      response = await deps.fetch(`${base}${path}`, {
        method: 'POST',
        credentials: 'omit',
        cache: 'no-store',
        headers,
        body: JSON.stringify(body),
        signal: opts.signal,
      });
    } catch {
      if (opts.signal?.aborted) return { ok: true, aborted: true };
      return { ok: false, fallback: true };
    }
    const type = response.headers.get('content-type') ?? '';
    if (!type.startsWith('text/event-stream') || !response.body) {
      const json = (await response.json().catch(() => null)) as ApiResponse<unknown> | null;
      if (json && json.ok === false) return json;
      return { ok: false, fallback: true };
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    const parser = new SseParser();
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        for (const event of parser.push(decoder.decode(value, { stream: true }))) {
          opts.onEvent(event);
        }
      }
      return { ok: true };
    } catch {
      if (opts.signal?.aborted) return { ok: true, aborted: true };
      return { ok: false, interrupted: true };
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

export const streamApi = createStreamClient({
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

/** The first useful message of a failure (a field's validation issue, else the message). */
export function firstError(failure: ApiFailure | null): string | null {
  if (!failure) return null;
  const d = failure.error.details;
  if (failure.error.code === 'VALIDATION_ERROR' && Array.isArray(d) && d[0]) {
    const issue = d[0] as { path?: string; message?: string };
    return `${issue.path?.replace(/^value\./, '') ?? 'value'}: ${issue.message ?? 'invalid'}`;
  }
  return failure.error.message;
}
