import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { toErrorEnvelope, AppError } from '@zuilt/errors';
import type { Logger } from '@zuilt/logger';
import { json, type RouteHandler } from './handler';

/**
 * node:http adapter: turns Node requests into Web `Request`s for the API handler and
 * writes the Web `Response` back. Bodies are capped (the handlers read at most 16 KB of
 * JSON; anything over MAX_BODY_BYTES is refused before it is buffered further).
 */

export const MAX_BODY_BYTES = 1024 * 1024;

class PayloadTooLargeError extends AppError {
  constructor() {
    super('BAD_REQUEST', 'The request body is too large.');
  }
}

async function readBody(req: IncomingMessage): Promise<Buffer | undefined> {
  const method = (req.method ?? 'GET').toUpperCase();
  if (method === 'GET' || method === 'HEAD') return undefined;
  const declared = Number(req.headers['content-length'] ?? '0');
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) throw new PayloadTooLargeError();
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    size += buf.length;
    if (size > MAX_BODY_BYTES) throw new PayloadTooLargeError();
    chunks.push(buf);
  }
  return chunks.length > 0 ? Buffer.concat(chunks) : undefined;
}

export async function toWebRequest(req: IncomingMessage): Promise<Request> {
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) for (const v of value) headers.append(key, v);
    else headers.set(key, value);
  }
  // The URL's host only matters for logging and same-origin checks; never trust it for more.
  const url = new URL(req.url ?? '/', 'http://localhost');
  const body = await readBody(req);
  return new Request(url, {
    method: req.method ?? 'GET',
    headers,
    body: body ? new Uint8Array(body) : undefined,
  });
}

export async function writeWebResponse(
  res: ServerResponse,
  response: Response,
  method: string,
): Promise<void> {
  const headers: Record<string, string | string[]> = {};
  response.headers.forEach((value, key) => {
    headers[key] = value;
  });
  res.writeHead(response.status, headers);
  if (method.toUpperCase() === 'HEAD' || response.body === null) {
    res.end();
    return;
  }
  res.end(Buffer.from(await response.arrayBuffer()));
}

export function createNodeListener(handler: RouteHandler, logger: Logger) {
  return (req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      let response: Response;
      try {
        response = await handler(await toWebRequest(req));
      } catch (error) {
        const requestId = `req_${crypto.randomUUID()}`;
        if (!(error instanceof PayloadTooLargeError)) {
          logger.error('unhandled API error', { err: error, requestId });
        }
        const status = error instanceof PayloadTooLargeError ? 413 : 500;
        response = json(toErrorEnvelope(error, requestId), status, requestId);
      }
      try {
        await writeWebResponse(res, response, req.method ?? 'GET');
      } catch (error) {
        logger.warn('failed to write API response', { err: error });
        res.destroy();
      }
    })();
  };
}

/** Start the HTTP server for the API on `port` (0 = any free port, for tests). */
export function startApiServer(options: {
  port: number;
  handler: RouteHandler;
  logger: Logger;
  host?: string;
}): Server {
  const server = createServer(createNodeListener(options.handler, options.logger));
  // Rumpty's load balancer keeps connections alive longer than Node's 5 s default.
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;
  server.listen(options.port, options.host);
  return server;
}

export function parsePort(value: string | undefined): number | undefined {
  if (value === undefined || value.trim() === '') return undefined;
  const n = Number(value);
  return Number.isInteger(n) && n > 0 && n < 65536 ? n : undefined;
}
