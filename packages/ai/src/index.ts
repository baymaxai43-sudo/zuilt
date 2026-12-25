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
 * M4 status: `GeminiProvider.generate()` performs real `generateContent` calls
 * (structured JSON output via `responseSchema`). It has not been exercised against
 * the live API yet because no GEMINI_API_KEY was provided (docs/deferred.md); its
 * request/response handling is unit-tested with an injected `fetch`.
 */
import type { AiProviderName, ServerEnv } from '@zuilt/config';
import { AppError, ConfigError } from '@zuilt/errors';

export type AiRole = 'system' | 'user' | 'assistant' | 'tool';

export interface AiMessage {
  role: AiRole;
  content: string;
}

/**
 * Structured-output schema in the OpenAPI subset Gemini accepts
 * (`type`, `properties`, `items`, `required`, `enum`, `nullable`, `description`).
 */
export type AiResponseSchema = Record<string, unknown>;

export interface GenerateRequest {
  messages: AiMessage[];
  /** JSON schema for structured output. When set the model must answer with JSON. */
  responseSchema?: AiResponseSchema;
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

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

export interface GeminiConfig {
  apiKey: string | undefined;
  model: string;
  /** Injected for tests; defaults to the global fetch. */
  fetch?: FetchLike;
  /** Per-call timeout. Default 60 s. */
  timeoutMs?: number;
  /** API base. Default https://generativelanguage.googleapis.com/v1beta */
  baseUrl?: string;
}

const GEMINI_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta';
const MODEL_NAME = /^[A-Za-z0-9._-]{1,100}$/;

interface GeminiResponse {
  candidates?: {
    content?: { parts?: { text?: string }[] };
    finishReason?: string;
  }[];
  promptFeedback?: { blockReason?: string };
  usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number };
}

/** Upstream failure from the AI provider. Never carries the request, key or raw body. */
export class AiProviderError extends AppError {
  readonly reason: string;
  constructor(reason: string, message: string, cause?: unknown) {
    super('UPSTREAM_ERROR', message, { details: { reason }, cause, expose: false });
    this.name = 'AiProviderError';
    this.reason = reason;
  }
}

export class GeminiProvider implements AiProvider {
  readonly name = 'gemini' as const;
  readonly model: string;
  readonly #apiKey: string | undefined;
  readonly #fetch: FetchLike;
  readonly #timeoutMs: number;
  readonly #baseUrl: string;

  constructor(config: GeminiConfig) {
    this.model = config.model;
    this.#apiKey = config.apiKey;
    this.#fetch = config.fetch ?? ((input, init) => fetch(input, init));
    this.#timeoutMs = config.timeoutMs ?? 60_000;
    this.#baseUrl = config.baseUrl ?? GEMINI_BASE_URL;
  }

  isConfigured(): boolean {
    return Boolean(this.#apiKey);
  }

  async generate(request: GenerateRequest): Promise<GenerateResult> {
    if (!this.isConfigured()) {
      throw new ConfigError('GEMINI_API_KEY is not set; the AI provider is not configured.');
    }
    if (!MODEL_NAME.test(this.model)) throw new ConfigError('GEMINI_MODEL is not a valid name.');

    const system = request.messages.filter((m) => m.role === 'system').map((m) => m.content);
    const contents = request.messages
      .filter((m) => m.role !== 'system')
      .map((m) => ({
        role: m.role === 'assistant' ? 'model' : 'user',
        parts: [{ text: m.content }],
      }));
    if (contents.length === 0) throw new AppError('BAD_REQUEST', 'No prompt content.');

    const body: Record<string, unknown> = {
      contents,
      generationConfig: {
        temperature: request.temperature ?? 0,
        ...(request.maxOutputTokens ? { maxOutputTokens: request.maxOutputTokens } : {}),
        ...(request.responseSchema
          ? { responseMimeType: 'application/json', responseSchema: request.responseSchema }
          : {}),
      },
    };
    if (system.length > 0) body.systemInstruction = { parts: [{ text: system.join('\n\n') }] };

    const timeout = AbortSignal.timeout(this.#timeoutMs);
    const signal = request.signal ? AbortSignal.any([request.signal, timeout]) : timeout;
    let response: Response;
    try {
      response = await this.#fetch(
        `${this.#baseUrl}/models/${encodeURIComponent(this.model)}:generateContent`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-goog-api-key': this.#apiKey! },
          body: JSON.stringify(body),
          signal,
        },
      );
    } catch (error) {
      const timedOut = timeout.aborted;
      throw new AiProviderError(
        timedOut ? 'ai_timeout' : 'ai_unreachable',
        timedOut ? 'The AI provider timed out.' : 'The AI provider could not be reached.',
        error,
      );
    }

    if (!response.ok) {
      // The body may echo the request; read it for nothing but discard it.
      await response.body?.cancel().catch(() => undefined);
      const reason =
        response.status === 429
          ? 'ai_rate_limited'
          : response.status === 401 || response.status === 403
            ? 'ai_unauthorized'
            : 'ai_http_error';
      throw new AiProviderError(reason, `The AI provider answered HTTP ${response.status}.`);
    }

    let payload: GeminiResponse;
    try {
      payload = (await response.json()) as GeminiResponse;
    } catch (error) {
      throw new AiProviderError('ai_bad_response', 'The AI provider sent invalid JSON.', error);
    }
    if (payload.promptFeedback?.blockReason) {
      throw new AiProviderError('ai_blocked', 'The AI provider refused the request.');
    }
    const candidate = payload.candidates?.[0];
    const finish = candidate?.finishReason;
    if (finish && finish !== 'STOP' && finish !== 'MAX_TOKENS') {
      throw new AiProviderError('ai_blocked', `The AI provider stopped (${finish}).`);
    }
    if (finish === 'MAX_TOKENS' && request.responseSchema) {
      throw new AiProviderError('ai_truncated', 'The AI answer was cut off.');
    }
    const text = (candidate?.content?.parts ?? []).map((p) => p.text ?? '').join('');
    if (text.length === 0) throw new AiProviderError('ai_empty', 'The AI provider sent no text.');

    const result: GenerateResult = { text, provider: this.name, model: this.model };
    if (payload.usageMetadata) {
      result.usage = {
        inputTokens: payload.usageMetadata.promptTokenCount ?? 0,
        outputTokens: payload.usageMetadata.candidatesTokenCount ?? 0,
      };
    }
    if (request.responseSchema) {
      try {
        result.data = JSON.parse(text);
      } catch (error) {
        throw new AiProviderError('ai_bad_json', 'The AI answer was not valid JSON.', error);
      }
    }
    return result;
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
