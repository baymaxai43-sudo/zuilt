import { httpStatusFor, toErrorEnvelope, toSuccessEnvelope } from '@zuilt/errors';
import type { Logger } from '@zuilt/logger';

/**
 * Typed wrapper for every App Router API route.
 *
 *  - assigns a request id (honours a well-formed incoming `x-request-id`)
 *  - wraps results in the success envelope, and any thrown error in the error envelope
 *  - logs one structured line per request (redacted by @zuilt/logger)
 *  - sets `cache-control: no-store` and `x-request-id`
 *
 * Authentication/authorization hooks (M2/M3) and rate limiting plug in here so
 * individual routes never re-implement them.
 */

export interface ApiContext {
  requestId: string;
  logger: Logger;
  request: Request;
}

export interface ApiResult<T> {
  data: T;
  status?: number;
  headers?: Record<string, string>;
}

export type ApiHandler<T> = (ctx: ApiContext) => Promise<ApiResult<T>>;

const REQUEST_ID_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;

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

export function createApiRoute<T>(getLogger: () => Logger, handler: ApiHandler<T>) {
  return async function route(request: Request): Promise<Response> {
    const started = performance.now();
    const requestId = resolveRequestId(request);
    const logger = getLogger().child({ requestId });
    const path = new URL(request.url).pathname;
    try {
      const result = await handler({ requestId, logger, request });
      const status = result.status ?? 200;
      logger.info('request completed', {
        method: request.method,
        path,
        status,
        durationMs: Math.round(performance.now() - started),
      });
      return json(toSuccessEnvelope(result.data, requestId), status, requestId, result.headers);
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
