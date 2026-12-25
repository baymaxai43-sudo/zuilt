/**
 * @zuilt/ai — the single entry point for model access.
 *
 * Business logic depends only on the `AiProvider` interface and asks for a
 * provider through `getAiProvider(env)`. Which provider/model is used is decided
 * by configuration (AI_PROVIDER, GEMINI_MODEL) in one place.
 *
 * Policy (spec §10): Gemini is the only provider. There is deliberately no
 * fallback chain: if Gemini is unavailable the call fails with a typed error;
 * it is never silently retried against another vendor.
 *
 * M1 status: interface + configuration only. Real generation (structured output,
 * tool calling) is implemented in M6 and tested against the live API then.
 */
import type { AiProviderName, ServerEnv } from '@zuilt/config';
import { ConfigError, NotImplementedError } from '@zuilt/errors';

export type AiRole = 'system' | 'user' | 'assistant' | 'tool';

export interface AiMessage {
  role: AiRole;
  content: string;
}

export interface GenerateRequest {
  messages: AiMessage[];
  /** JSON schema for structured output (M6). */
  responseSchema?: Record<string, unknown>;
  temperature?: number;
  maxOutputTokens?: number;
  /** Abort long generations (e.g. worker shutdown). */
  signal?: AbortSignal;
}

export interface GenerateResult {
  text: string;
  /** Parsed structured output when a responseSchema was supplied. */
  data?: unknown;
  usage?: { inputTokens: number; outputTokens: number };
  provider: AiProviderName;
  model: string;
}

export interface AiProvider {
  readonly name: AiProviderName;
  readonly model: string;
  /** True when the provider has the configuration it needs (e.g. an API key). */
  isConfigured(): boolean;
  generate(request: GenerateRequest): Promise<GenerateResult>;
}

export interface GeminiConfig {
  apiKey: string | undefined;
  model: string;
}

export class GeminiProvider implements AiProvider {
  readonly name = 'gemini' as const;
  readonly model: string;
  readonly #apiKey: string | undefined;

  constructor(config: GeminiConfig) {
    this.model = config.model;
    this.#apiKey = config.apiKey;
  }

  isConfigured(): boolean {
    return Boolean(this.#apiKey);
  }

  generate(request: GenerateRequest): Promise<GenerateResult> {
    void request;
    if (!this.isConfigured()) {
      return Promise.reject(
        new ConfigError('GEMINI_API_KEY is not set; the AI provider is not configured.'),
      );
    }
    return Promise.reject(
      new NotImplementedError('AI generation is not available yet (planned for M6).'),
    );
  }

  /** Never serialise the key. */
  toJSON() {
    return { name: this.name, model: this.model, configured: this.isConfigured() };
  }
}

type ProviderFactory = (env: ServerEnv) => AiProvider;

const PROVIDERS: Record<AiProviderName, ProviderFactory> = {
  gemini: (env) => new GeminiProvider({ apiKey: env.GEMINI_API_KEY, model: env.GEMINI_MODEL }),
};

/** Resolve the configured provider. There is exactly one active provider and no fallback. */
export function getAiProvider(env: ServerEnv): AiProvider {
  const factory = PROVIDERS[env.AI_PROVIDER];
  if (!factory) throw new ConfigError(`Unsupported AI_PROVIDER`);
  return factory(env);
}

export function supportedAiProviders(): AiProviderName[] {
  return Object.keys(PROVIDERS) as AiProviderName[];
}
