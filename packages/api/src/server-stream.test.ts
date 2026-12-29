import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { createLogger } from '@zuilt/logger';
import { createStreamRoute, sseEvent } from './handler';
import { startApiServer } from './server';

/**
 * The node:http adapter streams server-sent events as they are produced and aborts the
 * request's signal when the client disconnects (how Stop cancels a reply on the server).
 */
describe('server-sent events over node:http', () => {
  let server: Server | undefined;
  afterEach(async () => {
    server?.closeAllConnections();
    await new Promise((r) => server?.close(r));
  });

  async function serve(handler: Parameters<typeof startApiServer>[0]['handler']) {
    server = startApiServer({
      port: 0,
      host: '127.0.0.1',
      logger: createLogger({ level: 'silent' }),
      handler,
    });
    await new Promise((r) => server!.once('listening', r));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  it('delivers each event before the stream ends', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const route = createStreamRoute(
      () => createLogger({ level: 'silent' }),
      async () => {
        const encoder = new TextEncoder();
        return {
          stream: new ReadableStream<Uint8Array>({
            async start(controller) {
              controller.enqueue(encoder.encode(sseEvent('delta', { text: 'first' })));
              await gate;
              controller.enqueue(encoder.encode(sseEvent('done', { ok: true })));
              controller.close();
            },
          }),
        };
      },
    );
    const base = await serve(route);
    const res = await fetch(`${base}/s`, { method: 'POST' });
    expect(res.headers.get('content-type')).toBe('text/event-stream; charset=utf-8');
    expect(res.headers.get('cache-control')).toBe('no-store, no-transform');
    const reader = res.body!.getReader();
    const first = new TextDecoder().decode((await reader.read()).value);
    expect(first).toBe('event: delta\ndata: {"text":"first"}\n\n'); // arrived while the gate is shut
    release();
    let rest = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      rest += new TextDecoder().decode(value);
    }
    expect(rest).toBe('event: done\ndata: {"ok":true}\n\n');
  });

  it('aborts the request signal and cancels the stream when the client disconnects', async () => {
    let aborted!: () => void;
    const sawAbort = new Promise<void>((r) => (aborted = r));
    let cancelled = false;
    const route = createStreamRoute(
      () => createLogger({ level: 'silent' }),
      async ({ request }) => {
        request.signal.addEventListener('abort', () => aborted());
        return {
          stream: new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode(': open\n\n'));
            },
            cancel() {
              cancelled = true;
            },
          }),
        };
      },
    );
    const base = await serve(route);
    const client = new AbortController();
    const res = await fetch(`${base}/s`, { method: 'POST', signal: client.signal });
    await res.body!.getReader().read();
    client.abort();
    await sawAbort;
    await new Promise((r) => setTimeout(r, 50));
    expect(cancelled).toBe(true);
  });

  it('answers failures before the stream starts with the JSON error envelope', async () => {
    const route = createStreamRoute(
      () => createLogger({ level: 'silent' }),
      async () => {
        const { AppError } = await import('@zuilt/errors');
        throw new AppError('RATE_LIMITED', 'Slow down.');
      },
    );
    const base = await serve(route);
    const res = await fetch(`${base}/s`, { method: 'POST' });
    expect(res.status).toBe(429);
    expect(await res.json()).toMatchObject({ ok: false, error: { code: 'RATE_LIMITED' } });
  });
});
