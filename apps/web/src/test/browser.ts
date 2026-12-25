import { parseSetCookie } from 'cookie';

/**
 * Minimal cookie-keeping client for calling route handlers directly in tests,
 * the way a same-origin browser would (Origin header, JSON bodies, cookies).
 */

type Handler = (request: Request, context?: { params: Promise<never> }) => Promise<Response>;

export const ORIGIN = 'http://localhost:3000';

export interface CallResult {
  status: number;
  body: { ok: boolean; data?: any; error?: { code: string; message: string; details?: any } }; // eslint-disable-line @typescript-eslint/no-explicit-any
  response: Response;
}

export class TestBrowser {
  readonly cookies = new Map<string, string>();

  async call(
    handler: Handler,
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
      ...(this.cookies.size
        ? { cookie: [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ') }
        : {}),
      ...options.headers,
    };
    for (const [key, value] of Object.entries(headers)) if (value === '') delete headers[key];
    const request = new Request(`${ORIGIN}${options.path ?? '/api/test'}`, {
      method,
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    });
    const response = await handler(
      request,
      options.params
        ? ({ params: Promise.resolve(options.params) } as unknown as { params: Promise<never> })
        : undefined,
    );
    for (const raw of response.headers.getSetCookie()) {
      const parsed = parseSetCookie(raw);
      if (!parsed) continue;
      if (!parsed.value || parsed.maxAge === 0) this.cookies.delete(parsed.name);
      else this.cookies.set(parsed.name, parsed.value ?? '');
    }
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : {}, response };
  }
}
