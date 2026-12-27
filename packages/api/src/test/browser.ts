import type { RouteHandler } from '../handler';
import { ACTIVE_WORKSPACE_REQUEST_HEADER, ACTIVE_WORKSPACE_RESPONSE_HEADER } from '../session';

/**
 * Minimal client for calling API route handlers directly in tests, the way the web
 * app does from the browser: cross-origin from the web origin (Origin header on
 * writes), JSON bodies, `Authorization: Bearer <token>`, and the active-workspace
 * preference in `x-zuilt-workspace` (updated from `x-zuilt-active-workspace`).
 */

/** The web app's origin (allowed by the test services' CORS allow-list). */
export const ORIGIN = 'http://localhost:3000';
/** Where the API itself is served in tests. */
export const API_ORIGIN = 'http://localhost:4000';

export interface CallResult {
  status: number;
  body: { ok: boolean; data?: any; error?: { code: string; message: string; details?: any } }; // eslint-disable-line @typescript-eslint/no-explicit-any
  response: Response;
}

export class TestBrowser {
  /** Supabase access token sent as a bearer token (undefined = signed out). */
  token: string | undefined;
  /** The web app's active-workspace preference (its cookie), sent as a header. */
  activeWorkspace: string | undefined;

  async call(
    handler: RouteHandler,
    options: {
      method?: string;
      path?: string;
      body?: unknown;
      params?: Record<string, string>;
      headers?: Record<string, string>;
    } = {},
  ): Promise<CallResult> {
    const method = options.method ?? (options.body === undefined ? 'GET' : 'POST');
    const headers: Record<string, string> = {
      ...(method === 'GET' ? {} : { origin: ORIGIN }),
      ...(options.body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(this.token ? { authorization: `Bearer ${this.token}` } : {}),
      ...(this.activeWorkspace ? { [ACTIVE_WORKSPACE_REQUEST_HEADER]: this.activeWorkspace } : {}),
      ...options.headers,
    };
    for (const [key, value] of Object.entries(headers)) if (value === '') delete headers[key];
    const request = new Request(`${API_ORIGIN}${options.path ?? '/api/test'}`, {
      method,
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    });
    const response = await handler(
      request,
      options.params ? { params: Promise.resolve(options.params) } : undefined,
    );
    const active = response.headers.get(ACTIVE_WORKSPACE_RESPONSE_HEADER);
    if (active !== null) this.activeWorkspace = active === '' ? undefined : active;
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : {}, response };
  }
}
