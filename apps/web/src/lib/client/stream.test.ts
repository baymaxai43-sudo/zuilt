import { describe, expect, it } from 'vitest';
import { SseParser, createStreamClient, type ApiClientDeps, type StreamEvent } from './api';

describe('SseParser', () => {
  it('parses complete events and buffers partial ones across chunks', () => {
    const p = new SseParser();
    expect(p.push('event: delta\ndata: {"text":"He')).toEqual([]);
    expect(p.push('llo"}\n\nevent: done\ndata: {"content":"Hello"}\n\n')).toEqual([
      { event: 'delta', data: { text: 'Hello' } },
      { event: 'done', data: { content: 'Hello' } },
    ]);
  });

  it('handles CRLF, keep-alive comments, default event names and multi-line data', () => {
    const p = new SseParser();
    const events = p.push(
      ': keep-alive\r\n\r\ndata: {"a":1}\r\n\r\nevent: tool\ndata: {"name":\ndata: "x"}\n\n',
    );
    expect(events).toEqual([
      { event: 'message', data: { a: 1 } },
      { event: 'tool', data: { name: 'x' } },
    ]);
  });

  it('skips malformed and non-object data without breaking later events', () => {
    const p = new SseParser();
    expect(
      p.push(
        'event: delta\ndata: {nope\n\nevent: delta\ndata: 42\n\nevent: x\ndata: {"ok":true}\n\n',
      ),
    ).toEqual([{ event: 'x', data: { ok: true } }]);
  });
});

function sseResponse(chunks: string[], opts: { failAfter?: number } = {}) {
  const enc = new TextEncoder();
  let i = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (opts.failAfter !== undefined && i >= opts.failAfter) {
        controller.error(new Error('connection reset'));
        return;
      }
      if (i < chunks.length) controller.enqueue(enc.encode(chunks[i++]!));
      else controller.close();
    },
  });
  return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
}

function streamClient(options: {
  apiUrl?: string | null;
  token?: string | null;
  respond?: () => Response | Promise<Response>;
}) {
  const seen: { url: string; init: RequestInit }[] = [];
  const deps: ApiClientDeps = {
    apiUrl: () => (options.apiUrl === undefined ? 'https://api.zuilt.test' : options.apiUrl),
    accessToken: async () => (options.token === undefined ? 'access-token' : options.token),
    fetch: async (input, init) => {
      seen.push({ url: String(input), init: init ?? {} });
      if (!options.respond) throw new Error('no response');
      return options.respond();
    },
  };
  return { streamApi: createStreamClient(deps), seen };
}

describe('createStreamClient', () => {
  it('POSTs to the backend with the bearer token and delivers each event in order', async () => {
    const { streamApi, seen } = streamClient({
      respond: () =>
        sseResponse([
          'event: start\ndata: {}\n\nevent: delta\ndata: {"text":"Hi"}\n',
          '\nevent: done\ndata: {"content":"Hi"}\n\n',
        ]),
    });
    const events: StreamEvent[] = [];
    const out = await streamApi(
      '/api/x/stream',
      { content: 'Hello' },
      {
        onEvent: (e) => events.push(e),
      },
    );
    expect(out).toEqual({ ok: true });
    expect(events.map((e) => e.event)).toEqual(['start', 'delta', 'done']);
    expect(seen[0]!.url).toBe('https://api.zuilt.test/api/x/stream');
    expect(seen[0]!.init).toMatchObject({
      method: 'POST',
      credentials: 'omit',
      headers: {
        authorization: 'Bearer access-token',
        accept: 'text/event-stream',
        'content-type': 'application/json',
      },
      body: '{"content":"Hello"}',
    });
  });

  it('returns the API error envelope answered before streaming (e.g. rate limit)', async () => {
    const envelope = { ok: false, error: { code: 'RATE_LIMITED', message: 'Slow down' } };
    const { streamApi } = streamClient({
      respond: () =>
        new Response(JSON.stringify(envelope), {
          status: 429,
          headers: { 'content-type': 'application/json' },
        }),
    });
    expect(await streamApi('/s', {}, { onEvent: () => {} })).toEqual(envelope);
  });

  it('asks for the non-streaming fallback when the request fails or the reply is not a stream', async () => {
    const failing = streamClient({});
    expect(await failing.streamApi('/s', {}, { onEvent: () => {} })).toEqual({
      ok: false,
      fallback: true,
    });
    const html = streamClient({
      respond: () => new Response('<html>', { headers: { 'content-type': 'text/html' } }),
    });
    expect(await html.streamApi('/s', {}, { onEvent: () => {} })).toEqual({
      ok: false,
      fallback: true,
    });
  });

  it('reports a network error without calling fetch when the API URL is missing', async () => {
    const { streamApi, seen } = streamClient({ apiUrl: null });
    const out = await streamApi('/s', {}, { onEvent: () => {} });
    expect(out).toMatchObject({ ok: false, error: { code: 'NETWORK_ERROR' } });
    expect(seen).toHaveLength(0);
  });

  it('sends no authorization header when signed out', async () => {
    const { streamApi, seen } = streamClient({ token: null, respond: () => sseResponse([]) });
    await streamApi('/s', {}, { onEvent: () => {} });
    expect(seen[0]!.init.headers).not.toHaveProperty('authorization');
  });

  it('reports an interrupted reply when the connection drops mid-stream', async () => {
    const { streamApi } = streamClient({
      respond: () => sseResponse(['event: delta\ndata: {"text":"Hal"}\n\n'], { failAfter: 1 }),
    });
    const events: StreamEvent[] = [];
    const out = await streamApi('/s', {}, { onEvent: (e) => events.push(e) });
    expect(out).toEqual({ ok: false, interrupted: true });
    expect(events).toHaveLength(1);
  });

  it('treats the caller’s abort as a normal end', async () => {
    const abort = new AbortController();
    const before = streamClient({
      respond: () => {
        abort.abort();
        throw new DOMException('aborted', 'AbortError');
      },
    });
    expect(await before.streamApi('/s', {}, { signal: abort.signal, onEvent: () => {} })).toEqual({
      ok: true,
      aborted: true,
    });

    const mid = new AbortController();
    const during = streamClient({
      respond: () => sseResponse(['event: delta\ndata: {"text":"a"}\n\n'], { failAfter: 1 }),
    });
    const out = await during.streamApi(
      '/s',
      {},
      {
        signal: mid.signal,
        onEvent: () => mid.abort(),
      },
    );
    expect(out).toEqual({ ok: true, aborted: true });
  });
});
