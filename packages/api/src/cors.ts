import { toErrorEnvelope, ForbiddenError } from '@zuilt/errors';
import { json, resolveRequestId, type RouteHandler } from './handler';
import { ACTIVE_WORKSPACE_REQUEST_HEADER, ACTIVE_WORKSPACE_RESPONSE_HEADER } from './session';

/**
 * CORS for the backend API. The web app (another origin, on Vercel) calls the API
 * from the browser with `Authorization: Bearer <token>`; no cookies, so credentials
 * are never allowed.
 *
 *  - Only origins in the allow-list (CORS_ALLOWED_ORIGINS, exact match) get
 *    `Access-Control-Allow-Origin`; every response varies on `Origin`.
 *  - Preflight (`OPTIONS` with `Access-Control-Request-Method`) from an allowed origin
 *    answers 204 with the allowed methods and headers; from any other origin, 403
 *    without CORS headers, so the browser blocks the request.
 *  - Requests without `Origin` (server-to-server, health checks) pass through untouched.
 */

export const CORS_ALLOWED_METHODS = 'GET, POST, PUT, PATCH, DELETE, OPTIONS';
export const CORS_ALLOWED_HEADERS = [
  'authorization',
  'content-type',
  'x-request-id',
  ACTIVE_WORKSPACE_REQUEST_HEADER,
].join(', ');
export const CORS_EXPOSED_HEADERS = ['x-request-id', ACTIVE_WORKSPACE_RESPONSE_HEADER].join(', ');
const PREFLIGHT_MAX_AGE_SECONDS = '600';

function appendVary(headers: Headers, value: string) {
  const current = headers.get('vary');
  if (!current) headers.set('vary', value);
  else if (!current.split(',').some((v) => v.trim().toLowerCase() === value.toLowerCase())) {
    headers.set('vary', `${current}, ${value}`);
  }
}

export function withCors(handler: RouteHandler, allowedOrigins: () => string[]): RouteHandler {
  return async (request, context) => {
    const origin = request.headers.get('origin');
    let allowed = false;
    if (origin !== null) {
      try {
        allowed = allowedOrigins().includes(origin);
      } catch {
        allowed = false; // invalid configuration: allow nobody
      }
    }

    const isPreflight =
      request.method.toUpperCase() === 'OPTIONS' &&
      request.headers.has('access-control-request-method');
    if (isPreflight) {
      const requestId = resolveRequestId(request);
      if (!allowed) {
        const response = json(
          toErrorEnvelope(new ForbiddenError('This origin may not call the ZUILT API.'), requestId),
          403,
          requestId,
        );
        appendVary(response.headers, 'Origin');
        return response;
      }
      return new Response(null, {
        status: 204,
        headers: {
          'access-control-allow-origin': origin!,
          'access-control-allow-methods': CORS_ALLOWED_METHODS,
          'access-control-allow-headers': CORS_ALLOWED_HEADERS,
          'access-control-max-age': PREFLIGHT_MAX_AGE_SECONDS,
          'cache-control': 'no-store',
          vary: 'Origin, Access-Control-Request-Method, Access-Control-Request-Headers',
          'x-request-id': requestId,
        },
      });
    }

    const response = await handler(request, context);
    appendVary(response.headers, 'Origin');
    if (allowed) {
      response.headers.set('access-control-allow-origin', origin!);
      response.headers.set('access-control-expose-headers', CORS_EXPOSED_HEADERS);
    }
    return response;
  };
}
