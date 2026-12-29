import { describe, expect, it } from 'vitest';
import {
  AiProviderError,
  GeminiProvider,
  generateStreaming,
  isAiCancelled,
  readSse,
  type AiProvider,
} from './index';
import { TestOnlyScriptedAiProvider } from './testing';

const key = 'test-key-not-real-0000000';

/** A byte stream that delivers `chunks` one by one (optionally waiting between them). */
function byteStream(chunks: string[], delayMs = 0, signal?: AbortSignal) {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (signal?.aborted) {
        controller.error(new DOMException('aborted', 'AbortError'));
        return;
      }
      const next = chunks.shift();
      if (next === undefined) return controller.close();
      if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
      controller.enqueue(encoder.encode(next));
    },
  });
}

const sse = (payload: unknown) => `data: ${JSON.stringify(payload)}\r\n\r\n`;

describe('readSse', () => {
  it('yields each data payload, across chunk boundaries and CRLF', async () => {
    const body = byteStream([
      'data: {"a"',
      ':1}\r\n\r\ndata: {"b":2}\n',
      '\n: comment\n\ndata: [DONE]\n\n',
    ]);
    const out: string[] = [];
    for await (const d of readSse(body)) out.push(d);
    expect(out).toEqual(['{"a":1}', '{"b":2}']);
  });
});

describe('GeminiProvider.stream (injected fetch — no live call)', () => {
  it('streams text deltas, collects tool calls and usage, and calls the SSE endpoint', async () => {
    const captured: { url: string; init: RequestInit }[] = [];
    const provider = new GeminiProvider({
      apiKey: key,
      model: 'gemini-test',
      fetch: async (url, init) => {
        captured.push({ url, init });
        return new Response(
          byteStream([
            sse({ candidates: [{ content: { parts: [{ text: 'Hel' }] } }] }),
            sse({ candidates: [{ content: { parts: [{ text: 'lo', thought: false }] } }] }),
            sse({ candidates: [{ content: { parts: [{ text: 'secret', thought: true }] } }] }),
            sse({
              candidates: [
                {
                  content: {
                    parts: [
                      {
                        functionCall: { name: 'list_applications', args: { filter: 'all' } },
                        thoughtSignature: 'sig',
                      },
                    ],
                  },
                  finishReason: 'STOP',
                },
              ],
              usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 4 },
            }),
          ]),
          { status: 200, headers: { 'content-type': 'text/event-stream' } },
        );
      },
    });
    const deltas: string[] = [];
    const result = await provider.stream(
      {
        messages: [{ role: 'user', content: 'hi' }],
        tools: [{ name: 'list_applications', description: 'x' }],
      },
      (d) => deltas.push(d),
    );
    expect(captured[0]!.url).toBe(
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-test:streamGenerateContent?alt=sse',
    );
    expect(deltas).toEqual(['Hel', 'lo']);
    expect(result).toMatchObject({
      text: 'Hello',
      toolCalls: [{ name: 'list_applications', args: { filter: 'all' }, signature: 'sig' }],
      usage: { inputTokens: 12, outputTokens: 4 },
    });
  });

  it('turns an abort into ai_cancelled (Stop button), mid-stream and before the response', async () => {
    const controller = new AbortController();
    const provider = new GeminiProvider({
      apiKey: key,
      model: 'gemini-test',
      fetch: async (_url, init) =>
        new Response(
          byteStream(
            [
              sse({ candidates: [{ content: { parts: [{ text: 'one ' }] } }] }),
              sse({ candidates: [{ content: { parts: [{ text: 'two' }] } }] }),
            ],
            30,
            init.signal ?? undefined,
          ),
          { status: 200 },
        ),
    });
    const deltas: string[] = [];
    const pending = provider.stream(
      { messages: [{ role: 'user', content: 'hi' }], signal: controller.signal },
      (d) => {
        deltas.push(d);
        controller.abort();
      },
    );
    const error = await pending.catch((e: unknown) => e);
    expect(isAiCancelled(error)).toBe(true);
    expect(deltas).toEqual(['one ']);

    const refusing = new GeminiProvider({
      apiKey: key,
      model: 'gemini-test',
      fetch: async () => {
        throw new DOMException('aborted', 'AbortError');
      },
    });
    const aborted = new AbortController();
    aborted.abort();
    await expect(
      refusing.stream(
        { messages: [{ role: 'user', content: 'hi' }], signal: aborted.signal },
        () => {},
      ),
    ).rejects.toMatchObject({ reason: 'ai_cancelled' });
    await expect(
      refusing.generate({ messages: [{ role: 'user', content: 'hi' }], signal: aborted.signal }),
    ).rejects.toMatchObject({ reason: 'ai_cancelled' });
  });

  it('maps HTTP errors and blocked/empty streams to typed errors without leaking the body', async () => {
    const status = (code: number) =>
      new GeminiProvider({
        apiKey: key,
        model: 'gemini-test',
        fetch: async () => new Response(`echo ${key}`, { status: code }),
      });
    await expect(
      status(429).stream({ messages: [{ role: 'user', content: 'hi' }] }, () => {}),
    ).rejects.toMatchObject({ reason: 'ai_rate_limited' });
    const blocked = new GeminiProvider({
      apiKey: key,
      model: 'gemini-test',
      fetch: async () =>
        new Response(byteStream([sse({ candidates: [{ finishReason: 'SAFETY' }] })]), {
          status: 200,
        }),
    });
    await expect(
      blocked.stream({ messages: [{ role: 'user', content: 'hi' }] }, () => {}),
    ).rejects.toMatchObject({ reason: 'ai_blocked' });
    const empty = new GeminiProvider({
      apiKey: key,
      model: 'gemini-test',
      fetch: async () => new Response(byteStream([]), { status: 200 }),
    });
    const err = await empty
      .stream({ messages: [{ role: 'user', content: 'hi' }] }, () => {})
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AiProviderError);
    expect((err as AiProviderError).reason).toBe('ai_empty');
    expect(String((err as Error).message)).not.toContain(key);
  });

  it('refuses to stream structured output', async () => {
    const provider = new GeminiProvider({
      apiKey: key,
      model: 'm',
      fetch: async () => new Response(''),
    });
    await expect(
      provider.stream({ messages: [{ role: 'user', content: 'x' }], responseSchema: {} }, () => {}),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });
});

describe('generateStreaming', () => {
  it('streams when the provider can, and falls back to one delta when it cannot', async () => {
    const streaming = new TestOnlyScriptedAiProvider(() => ({ text: 'abcdefgh' }), true, {
      chunkSize: 3,
    });
    const a: string[] = [];
    expect((await generateStreaming(streaming, { messages: [] }, (d) => a.push(d))).text).toBe(
      'abcdefgh',
    );
    expect(a).toEqual(['abc', 'def', 'gh']);

    const plain: AiProvider = new TestOnlyScriptedAiProvider(() => ({ text: 'whole' }), true, {
      streaming: false,
    });
    expect(plain.stream).toBeUndefined();
    const b: string[] = [];
    await generateStreaming(plain, { messages: [] }, (d) => b.push(d));
    expect(b).toEqual(['whole']);
    await expect(
      generateStreaming(plain, { messages: [], responseSchema: {} }, () => {}),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });
});
