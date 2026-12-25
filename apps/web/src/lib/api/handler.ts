import {
  AppError,
  ForbiddenError,
  httpStatusFor,
  toErrorEnvelope,
  toSuccessEnvelope,
} from '@zuilt/errors';
import type { Logger } from '@zuilt/logger';
import type { z } from 'zod';
import { CookieJar } from '@/lib/http/cookies';

/**
 * Typed wrapper for every App Router API route.
 *
 *  - assigns a request id (honours a well-formed incoming `x-request-id`)
 *  - resolves dynamic route params and gives the handler a request-scoped cookie jar
 *  - refuses cross-site state-changing requests (Origin / Sec-Fetch-Site check)
 *  - wraps results in the success envelope, and any thrown error in the error envelope
 *  - logs one structured line per request (redacted by @zuilt/logger)
 *  - sets `cache-control: no-store`, `x-request-id` and any cookies the handler wrote
 *
 * Authentication is resolved by the handler through `requireUser` (lib/server/auth.ts)
 * and workspace membership through @zuilt/workspaces `requireMembership`, both
 * server-side, so routes never trust client-supplied identity or workspace access.
 * Rate limiting will plug in here (see docs/deferred.md).
 */

export type RouteParams = Record<string, string | string[] | undefined>;

export interface ApiContext<P extends RouteParams = RouteParams> {
  requestId: string;
  logger: Logger;
  request: Request;
  params: P;
  cookies: CookieJar;
}

export interface ApiResult<T> {
  data: T;
  status?: number;
  headers?: Record<string, string>;
}

export type ApiHandler<T, P extends RouteParams = RouteParams> = (
  ctx: ApiContext<P>,
) => Promise<ApiResult<T>>;

export interface RouteOptions {
  /**
   * Extra origins (besides the request's own) allowed to make state-changing
   * requests, e.g. the configured APP_URL behind a proxy. Evaluated per request.
   */
  allowedOrigins?: () => string[];
  /** Log the request path. Disable for paths that carry secrets. Default true. */
  logPath?: boolean;
}

const REQUEST_ID_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

export function resolveRequestId(request: Request): string {
  const incoming = request.headers.get('x-request-id');
  if (incoming && REQUEST_ID_PATTERN.test(incoming)) return incoming;
  return `req_${crypto.randomUUID()}`;
}

export function json(
  body: unknown,
  status: number,
  requestId: string,
  headers: Record<string, string> = {},
) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-request-id': requestId,
      ...headers,
    },
  });
}

/**
 * CSRF defence for cookie-authenticated, state-changing requests. Browsers send
 * `Origin` on cross-origin POST/PUT/PATCH/DELETE; `Sec-Fetch-Site` covers the rest.
 * Combined with JSON-only bodies (see readJson) and SameSite=Lax session cookies.
 */
export function assertSameOrigin(request: Request, extraOrigins: string[] = []): void {
  if (SAFE_METHODS.has(request.method.toUpperCase())) return;
  const allowed = new Set([new URL(request.url).origin, ...extraOrigins]);
  const origin = request.headers.get('origin');
  if (origin !== null) {
    if (!allowed.has(origin)) throw new ForbiddenError('Cross-site request refused.');
    return;
  }
  const site = request.headers.get('sec-fetch-site');
  if (site !== null && site !== 'same-origin' && site !== 'none') {
    throw new ForbiddenError('Cross-site request refused.');
  }
}

const MAX_JSON_BYTES = 16 * 1024;

/** Parse a JSON request body (application/json only, max 16 KB) and validate it. */
export async function readJson<S extends z.ZodType>(
  request: Request,
  schema: S,
): Promise<z.output<S>> {
  const type = request.headers.get('content-type') ?? '';
  if (!/^application\/json\b/i.test(type)) {
    throw new AppError('BAD_REQUEST', 'Send the request body as application/json.');
  }
  const text = await request.text();
  if (text.length > MAX_JSON_BYTES) {
    throw new AppError('BAD_REQUEST', 'The request body is too large.');
  }
  let body: unknown;
  try {
    body = text.length === 0 ? {} : JSON.parse(text);
  } catch {
    throw new AppError('BAD_REQUEST', 'The request body is not valid JSON.');
  }
  return schema.parse(body); // ZodError -> VALIDATION_ERROR envelope
}

export function createApiRoute<T, P extends RouteParams = RouteParams>(
  getLogger: () => Logger,
  handler: ApiHandler<T, P>,
  options: RouteOptions = {},
) {
  return async function route(
    request: Request,
    context?: { params: Promise<P> },
  ): Promise<Response> {
    const started = performance.now();
    const requestId = resolveRequestId(request);
    const logger = getLogger().child({ requestId });
    const path = options.logPath === false ? '(redacted)' : new URL(request.url).pathname;
    const cookies = CookieJar.fromRequest(request);
    try {
      assertSameOrigin(request, safeOrigins(options.allowedOrigins));
      const params = ((await context?.params) ?? {}) as P;
      const result = await handler({ requestId, logger, request, params, cookies });
      const status = result.status ?? 200;
      logger.info('request completed', {
        method: request.method,
        path,
        status,
        durationMs: Math.round(performance.now() - started),
      });
      const response = json(
        toSuccessEnvelope(result.data, requestId),
        status,
        requestId,
        result.headers,
      );
      cookies.applyTo(response.headers);
      return response;
    } catch (error) {
      const envelope = toErrorEnvelope(error, requestId);
      const status = httpStatusFor(error);
      logger[status >= 500 ? 'error' : 'warn']('request failed', {
        method: request.method,
        path,
        status,
        code: envelope.error.code,
        durationMs: Math.round(performance.now() - started),
        err: error,
      });
      const response = json(envelope, status, requestId);
      cookies.applyTo(response.headers);
      return response;
    }
  };
}

function safeOrigins(get?: () => string[]): string[] {
  if (!get) return [];
  try {
    return get();
  } catch {
    return [];
  }
}
