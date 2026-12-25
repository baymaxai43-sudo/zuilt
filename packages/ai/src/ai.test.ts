import { describe, expect, it } from 'vitest';
import { loadServerEnv } from '@zuilt/config';
import { ConfigError } from '@zuilt/errors';
import { AiProviderError, GeminiProvider, getAiProvider, supportedAiProviders } from './index';

describe('AI provider selection', () => {
  it('resolves Gemini from configuration', () => {
    const provider = getAiProvider(loadServerEnv({ GEMINI_MODEL: 'configured-model-name' }));
    expect(provider).toBeInstanceOf(GeminiProvider);
    expect(provider.name).toBe('gemini');
    expect(provider.model).toBe('configured-model-name');
  });

  it('registers only gemini (no fallback provider)', () => {
    expect(supportedAiProviders()).toEqual(['gemini']);
  });

  it('fails with ConfigError when the key is missing', async () => {
    const provider = getAiProvider(loadServerEnv({}));
    expect(provider.isConfigured()).toBe(false);
    await expect(
      provider.generate({ messages: [{ role: 'user', content: 'hi' }] }),
    ).rejects.toBeInstanceOf(ConfigError);
  });

  it('never serialises the key', () => {
    const key = 'test-key-not-real-0000000';
    const provider = getAiProvider(loadServerEnv({ GEMINI_API_KEY: key }));
    expect(provider.isConfigured()).toBe(true);
    expect(JSON.stringify(provider)).not.toContain(key);
  });
});

describe('GeminiProvider.generate (HTTP adapter, injected fetch — no live call)', () => {
  const key = 'test-key-not-real-0000000';
  type Captured = { url: string; init: RequestInit };

  function providerWith(reply: () => Response | Promise<Response>, captured: Captured[] = []) {
    return new GeminiProvider({
      apiKey: key,
      model: 'gemini-test',
      fetch: async (url, init) => {
        captured.push({ url, init });
        return reply();
      },
    });
  }
  const ok = (body: unknown) =>
    new Response(JSON.stringify(body), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });

  it('sends a structured-output generateContent request and parses JSON', async () => {
    const captured: Captured[] = [];
    const provider = providerWith(
      () =>
        ok({
          candidates: [{ content: { parts: [{ text: '{"a":1}' }] }, finishReason: 'STOP' }],
          usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 3 },
        }),
      captured,
    );
    const schema = { type: 'OBJECT', properties: { a: { type: 'INTEGER' } } };
    const result = await provider.generate({
      messages: [
        { role: 'system', content: 'rules' },
        { role: 'user', content: 'doc' },
      ],
      responseSchema: schema,
      maxOutputTokens: 100,
    });
    expect(result).toMatchObject({ data: { a: 1 }, provider: 'gemini', model: 'gemini-test' });
    expect(result.usage).toEqual({ inputTokens: 10, outputTokens: 3 });
    const call = captured[0]!;
    expect(call.url).toBe(
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-test:generateContent',
    );
    expect((call.init.headers as Record<string, string>)['x-goog-api-key']).toBe(key);
    const body = JSON.parse(String(call.init.body));
    expect(body.systemInstruction).toEqual({ parts: [{ text: 'rules' }] });
    expect(body.contents).toEqual([{ role: 'user', parts: [{ text: 'doc' }] }]);
    expect(body.generationConfig).toMatchObject({
      responseMimeType: 'application/json',
      responseSchema: schema,
      temperature: 0,
      maxOutputTokens: 100,
    });
    expect(String(call.init.body)).not.toContain(key);
  });

  it.each([
    [429, 'ai_rate_limited'],
    [403, 'ai_unauthorized'],
    [500, 'ai_http_error'],
  ])('maps HTTP %i to UPSTREAM_ERROR (%s) without leaking the body', async (status, reason) => {
    const provider = providerWith(() => new Response(`echo ${key}`, { status }));
    const error = await provider
      .generate({ messages: [{ role: 'user', content: 'x' }] })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AiProviderError);
    expect((error as AiProviderError).reason).toBe(reason);
    expect((error as AiProviderError).code).toBe('UPSTREAM_ERROR');
    expect(String((error as Error).message)).not.toContain(key);
  });

  it('rejects blocked, truncated, empty and non-JSON structured answers', async () => {
    const cases: [unknown, string][] = [
      [{ promptFeedback: { blockReason: 'SAFETY' } }, 'ai_blocked'],
      [{ candidates: [{ finishReason: 'SAFETY' }] }, 'ai_blocked'],
      [
        { candidates: [{ content: { parts: [{ text: '{"a"' }] }, finishReason: 'MAX_TOKENS' }] },
        'ai_truncated',
      ],
      [{ candidates: [{ content: { parts: [] }, finishReason: 'STOP' }] }, 'ai_empty'],
      [
        { candidates: [{ content: { parts: [{ text: 'not json' }] }, finishReason: 'STOP' }] },
        'ai_bad_json',
      ],
    ];
    for (const [body, reason] of cases) {
      const provider = providerWith(() => ok(body));
      const error = await provider
        .generate({
          messages: [{ role: 'user', content: 'x' }],
          responseSchema: { type: 'OBJECT' },
        })
        .catch((e: unknown) => e);
      expect((error as AiProviderError).reason).toBe(reason);
    }
  });

  it('reports network failures and timeouts as typed upstream errors', async () => {
    const failing = providerWith(() => Promise.reject(new Error('ECONNREFUSED')));
    await expect(
      failing.generate({ messages: [{ role: 'user', content: 'x' }] }),
    ).rejects.toMatchObject({ reason: 'ai_unreachable' });

    const slow = new GeminiProvider({
      apiKey: key,
      model: 'gemini-test',
      timeoutMs: 20,
      fetch: (_url, init) =>
        new Promise((_resolve, reject) =>
          init.signal?.addEventListener('abort', () => reject(new Error('aborted'))),
        ),
    });
    await expect(
      slow.generate({ messages: [{ role: 'user', content: 'x' }] }),
    ).rejects.toMatchObject({
      reason: 'ai_timeout',
    });
  });
});
