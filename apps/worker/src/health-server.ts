import { createServer, type Server } from 'node:http';

/**
 * Optional liveness endpoint. Some hosts only run "deployments" that listen on a
 * port; when PORT is set the worker answers GET /health (and /) with 200 so the
 * host keeps it running. With no PORT, nothing listens.
 */
export function startHealthServer(port: number | undefined): Server | null {
  if (port === undefined) return null;
  const server = createServer((req, res) => {
    if (req.method === 'GET' && (req.url === '/health' || req.url === '/')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', service: 'worker' }));
      return;
    }
    res.writeHead(404).end();
  });
  server.listen(port);
  return server;
}

export function parsePort(value: string | undefined): number | undefined {
  if (value === undefined || value.trim() === '') return undefined;
  const n = Number(value);
  return Number.isInteger(n) && n > 0 && n < 65536 ? n : undefined;
}
