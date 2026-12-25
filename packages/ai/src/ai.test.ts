import { describe, expect, it } from 'vitest';
import { loadServerEnv } from '@zuilt/config';
import { ConfigError, NotImplementedError } from '@zuilt/errors';
import { GeminiProvider, getAiProvider, supportedAiProviders } from './index';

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

  it('is not implemented in M1 even when configured, and never leaks the key', async () => {
    const key = 'test-key-not-real-0000000';
    const provider = getAiProvider(loadServerEnv({ GEMINI_API_KEY: key }));
    expect(provider.isConfigured()).toBe(true);
    await expect(provider.generate({ messages: [] })).rejects.toBeInstanceOf(NotImplementedError);
    expect(JSON.stringify(provider)).not.toContain(key);
  });
});
