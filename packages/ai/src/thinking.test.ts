import { describe, expect, it } from 'vitest';
import { GeminiProvider, thinkingConfigFor } from './index';

/** Lowered thinking for interactive chat (first words fast), with a safe fallback. */
describe('thinking settings', () => {
  it('maps models to the setting each accepts', () => {
    expect(thinkingConfigFor('gemini-2.5-flash-lite', 'low')).toEqual({ thinkingBudget: 0 });
    expect(thinkingConfigFor('gemini-2.5-pro', 'low')).toEqual({ thinkingBudget: 128 });
    expect(thinkingConfigFor('gemini-3.5-flash-lite', 'low')).toEqual({ thinkingLevel: 'low' });
    expect(thinkingConfigFor('gemini-2.0-flash', 'low')).toBeNull();
    expect(thinkingConfigFor('custom-model', 'low')).toBeNull();
  });

  const ok = () =>
    new Response(
      JSON.stringify({
        candidates: [{ content: { parts: [{ text: 'hi' }] }, finishReason: 'STOP' }],
      }),
      { status: 200 },
    );

  it('sends the setting and asks again without it when the model refuses it', async () => {
    const bodies: Record<string, unknown>[] = [];
    let n = 0;
    const provider = new GeminiProvider({
      apiKey: 'test-key-not-real-0000000',
      model: 'gemini-3.5-flash-lite',
      fetch: async (_url, init) => {
        bodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
        return n++ === 0 ? new Response('bad', { status: 400 }) : ok();
      },
    });
    const result = await provider.generate({
      messages: [{ role: 'user', content: 'hi' }],
      thinking: 'low',
    });
    expect(result.text).toBe('hi');
    expect((bodies[0]!.generationConfig as Record<string, unknown>).thinkingConfig).toEqual({
      thinkingLevel: 'low',
    });
    expect((bodies[1]!.generationConfig as Record<string, unknown>).thinkingConfig).toBeUndefined();
  });

  it('leaves the model default alone when not asked', async () => {
    const bodies: Record<string, unknown>[] = [];
    const provider = new GeminiProvider({
      apiKey: 'test-key-not-real-0000000',
      model: 'gemini-3.5-flash-lite',
      fetch: async (_url, init) => {
        bodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
        return ok();
      },
    });
    await provider.generate({ messages: [{ role: 'user', content: 'hi' }] });
    expect((bodies[0]!.generationConfig as Record<string, unknown>).thinkingConfig).toBeUndefined();
  });
});
