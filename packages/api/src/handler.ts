import {
  AppError,
  ForbiddenError,
  httpStatusFor,
  toErrorEnvelope,
  toSuccessEnvelope,
} from '@zuilt/errors';
import type { Logger } from '@zuilt/logger';
import type { z } from 'zod';
import { WorkspaceHint } from './session';

/**
 * Typed wrapper for every backend API route (served on Rumpty).
 *
 *  - assigns a request id (honours a well-formed incoming `x-request-id`)
 *  - resolves route params (the router passes them in the same `{ params }` shape the
 *    App Router used, so handlers did not change when they moved out of Next.js)
 *  - refuses state-changing requests from origins outside the allow-list
 *    (CORS_ALLOWED_ORIGINS); CORS itself is answered by cors.ts around the router
 *  - wraps results in the success envelope, and any thrown error in the error envelope
 *  - logs one structured line per request (redacted by @zuilt/logger)
 *  - sets `cache-control: no-store`, `x-request-id`, and `x-zuilt-active-workspace`
 *    when the handler changed the caller's active workspace
 *
 * Authentication is resolved by the handler through `requireUser` (session.ts) from
 * the `Authorization: Bearer <Supabase access token>` header, verified with Supabase
 * Auth; workspace membership through @zuilt/workspaces `requireMembership`, both
 * server-side, so routes never trust client-supplied identity or workspace access.
 * AI and discovery rate limits are enforced in the database (private.begin_ai_call,
 * discovery run limits) and surface here as 429 RATE_LIMITED.
 */

export type RouteParams = Record<string, string | string[] | undefined>;

export interface ApiContext<P extends RouteParams = RouteParams> {
  requestId: string;
  logger: Logger;
  request: Request;
  params: P;
  /** The caller's active-workspace preference (request header) and any change to it. */
  workspace: WorkspaceHint;
}

export interface ApiResult<T> {
  data: T;
  status?: number;
  headers?: Record<string, string>;
}

export type ApiHandler<T, P extends RouteParams = RouteParams> = (
  ctx: ApiContext<P>,
) => Promise<ApiResult<T>>;

export type RouteHandler = (
  request: Request,
  context?: { params: Promise<RouteParams> },
) => Promise<Response>;

export interface RouteOptions {
  /**
   * Origins (besides the request's own) allowed to make state-changing requests:
   * the CORS allow-list. Evaluated per request.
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
 * Defence in depth for state-changing requests. The API authenticates with a bearer
 * token (never cookies), so a cross-site page cannot ride a session; even so, a
 * browser request from an origin outside the allow-list is refused. Browsers always
 * send `Origin` on cross-origin POST/PUT/PATCH/DELETE; `Sec-Fetch-Site` covers the
 * rest. Server-to-server calls (the web app's server components) send neither.
 */
export function assertAllowedOrigin(request: Request, allowedOrigins: string[] = []): void {
  if (SAFE_METHODS.has(request.method.toUpperCase())) return;
  const allowed = new Set([new URL(request.url).origin, ...allowedOrigins]);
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
): RouteHandler {
  return async function route(request, context) {
    const started = performance.now();
    const requestId = resolveRequestId(request);
    const logger = getLogger().child({ requestId });
    const path = options.logPath === false ? '(redacted)' : new URL(request.url).pathname;
    const workspace = WorkspaceHint.fromRequest(request);
    try {
      assertAllowedOrigin(request, safeOrigins(options.allowedOrigins));
      const params = ((await context?.params) ?? {}) as P;
      const result = await handler({ requestId, logger, request, params, workspace });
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
      workspace.applyTo(response.headers);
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
      return json(envelope, status, requestId);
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

// ---------------------------------------------------------------------------
// Streaming routes (server-sent events)
// ---------------------------------------------------------------------------

/** One server-sent event, encoded. */
export function sseEvent(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

export interface StreamResult {
  stream: ReadableStream<Uint8Array>;
}

/**
 * Like createApiRoute, for a route that answers with a stream of server-sent events.
 * Everything that can fail up front (auth, membership, validation, rate limits) fails
 * with the normal JSON error envelope and status; once the stream starts, errors are
 * sent as an `error` event by the handler.
 */
export function createStreamRoute<P extends RouteParams = RouteParams>(
  getLogger: () => Logger,
  handler: (ctx: ApiContext<P>) => Promise<StreamResult>,
  options: RouteOptions = {},
): RouteHandler {
  return async function route(request, context) {
    const started = performance.now();
    const requestId = resolveRequestId(request);
    const logger = getLogger().child({ requestId });
    const path = options.logPath === false ? '(redacted)' : new URL(request.url).pathname;
    const workspace = WorkspaceHint.fromRequest(request);
    try {
      assertAllowedOrigin(request, safeOrigins(options.allowedOrigins));
      const params = ((await context?.params) ?? {}) as P;
      const { stream } = await handler({ requestId, logger, request, params, workspace });
      logger.info('stream started', {
        method: request.method,
        path,
        durationMs: Math.round(performance.now() - started),
      });
      return new Response(stream, {
        status: 200,
        headers: {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-store, no-transform',
          'x-accel-buffering': 'no',
          'x-request-id': requestId,
        },
      });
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
      return json(envelope, status, requestId);
    }
  };
}
