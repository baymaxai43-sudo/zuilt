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
 * Status: `GeminiProvider.generate()` performs real `generateContent` calls with
 * structured JSON output (`responseSchema`, M4) and function/tool calling (`tools`,
 * M6); `stream()` uses `streamGenerateContent?alt=sse` for the assistant's streamed
 * replies (text deltas + tool calls), and both honour an AbortSignal (Stop button). It
 * has not been exercised against the live API yet because no GEMINI_API_KEY was provided (docs/deferred.md); its request/response handling is unit-tested with
 * an injected `fetch`.
 */
import type { AiProviderName, ServerEnv } from '@zuilt/config';
import { AppError, ConfigError } from '@zuilt/errors';

export type AiRole = 'system' | 'user' | 'assistant' | 'tool';

/** A function call the model asked for (tool calling). */
export interface AiToolCall {
  name: string;
  args: Record<string, unknown>;
  /**
   * Opaque provider token that must be sent back with the call in the next request
   * (Gemini "thought signatures"). Never shown to users.
   */
  signature?: string;
}

/**
 * One turn of a model conversation.
 *  - `assistant` messages may carry the tool calls the model made (`toolCalls`).
 *  - `tool` messages carry one tool's result: `toolName` names it and `content` is the
 *    JSON-encoded result object.
 */
export interface AiMessage {
  role: AiRole;
  content: string;
  toolCalls?: AiToolCall[];
  toolName?: string;
}

/** A tool the model may call. `parameters` uses the same schema subset as structured output. */
export interface AiToolDeclaration {
  name: string;
  description: string;
  parameters?: AiResponseSchema;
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
  /**
   * Tools the model may call. Cannot be combined with `responseSchema` (the provider
   * does not support both in one request): run a tool phase first, then a structured
   * call with the tool results in `messages`.
   */
  tools?: AiToolDeclaration[];
  temperature?: number;
  maxOutputTokens?: number;
  /** Abort long generations (e.g. worker shutdown). */
  signal?: AbortSignal;
  /**
   * How much the model may think before answering. `low` keeps interactive chat fast
   * (the default thinking of recent models can add tens of seconds before the first
   * word). Omitted: the model's own default.
   */
  thinking?: 'low';
}

/**
 * The provider's thinking settings for a model, or null when the model has none we know
 * how to lower. 2.5 models take a token budget (Flash/Flash-Lite can turn it off, Pro
 * needs at least 128); newer models take a thinking level.
 */
export function thinkingConfigFor(model: string, thinking: 'low'): Record<string, unknown> | null {
  void thinking;
  const m = model.toLowerCase();
  if (!m.startsWith('gemini-')) return null;
  if (/^gemini-(1\.|2\.0)/.test(m)) return null;
  if (m.startsWith('gemini-2.5')) {
    return m.includes('pro') ? { thinkingBudget: 128 } : { thinkingBudget: 0 };
  }
  return { thinkingLevel: 'low' };
}

export interface GenerateResult {
  text: string;
  /** Parsed structured output when a responseSchema was supplied. */
  data?: unknown;
  /** Tool calls the model asked for (only when `tools` were supplied). */
  toolCalls?: AiToolCall[];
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
  /**
   * Optional streaming variant of `generate` (no structured output): calls `onText` with
   * each piece of answer text as it arrives and resolves with the same aggregated result
   * `generate` would return (full text, tool calls, usage). Abort with `request.signal`.
   */
  stream?(request: GenerateRequest, onText: (delta: string) => void): Promise<GenerateResult>;
}

/**
 * Stream when the provider can, otherwise fall back to one `generate` call and hand the
 * whole text over at once. Callers never need to know which happened.
 */
export async function generateStreaming(
  provider: AiProvider,
  request: GenerateRequest,
  onText: (delta: string) => void,
): Promise<GenerateResult> {
  if (request.responseSchema) {
    throw new AppError('BAD_REQUEST', 'Structured output cannot be streamed.');
  }
  if (provider.stream) return provider.stream(request, onText);
  const result = await provider.generate(request);
  if (result.text) onText(result.text);
  return result;
}

/** True when an error means the caller cancelled the AI call (Stop button, disconnect). */
export function isAiCancelled(error: unknown): boolean {
  return error instanceof AiProviderError && error.reason === 'ai_cancelled';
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
const TOOL_NAME = /^[a-zA-Z_][a-zA-Z0-9_]{0,63}$/;

type GeminiContent = { role: 'user' | 'model'; parts: Record<string, unknown>[] };

function parseToolResult(content: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(content);
    if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
      return value as Record<string, unknown>;
    }
    return { result: value };
  } catch {
    return { result: content };
  }
}

/** Map provider-neutral messages onto Gemini `contents` (consecutive tool results share one turn). */
export function toGeminiContents(messages: AiMessage[]): GeminiContent[] {
  const contents: GeminiContent[] = [];
  for (const m of messages) {
    if (m.role === 'system') continue;
    if (m.role === 'tool') {
      if (!m.toolName || !TOOL_NAME.test(m.toolName)) {
        throw new AppError('BAD_REQUEST', 'A tool result is missing its tool name.');
      }
      const part = {
        functionResponse: { name: m.toolName, response: parseToolResult(m.content) },
      };
      const last = contents.at(-1);
      if (last && last.role === 'user' && last.parts.every((p) => 'functionResponse' in p)) {
        last.parts.push(part);
      } else {
        contents.push({ role: 'user', parts: [part] });
      }
      continue;
    }
    if (m.role === 'assistant') {
      const parts: Record<string, unknown>[] = m.content ? [{ text: m.content }] : [];
      for (const call of m.toolCalls ?? []) {
        parts.push({
          functionCall: { name: call.name, args: call.args },
          ...(call.signature ? { thoughtSignature: call.signature } : {}),
        });
      }
      if (parts.length > 0) contents.push({ role: 'model', parts });
      continue;
    }
    contents.push({ role: 'user', parts: [{ text: m.content }] });
  }
  return contents;
}

interface GeminiPart {
  text?: string;
  thought?: boolean;
  thoughtSignature?: string;
  functionCall?: { name?: string; args?: Record<string, unknown> };
}

interface GeminiResponse {
  candidates?: {
    content?: { parts?: GeminiPart[] };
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

function cancelled(cause?: unknown) {
  return new AiProviderError('ai_cancelled', 'The AI call was cancelled.', cause);
}

function abortError(error: unknown, request: GenerateRequest, timeout: AbortSignal) {
  if (request.signal?.aborted) return cancelled(error);
  const timedOut = timeout.aborted;
  return new AiProviderError(
    timedOut ? 'ai_timeout' : 'ai_unreachable',
    timedOut ? 'The AI provider timed out.' : 'The AI provider could not be reached.',
    error,
  );
}

/** Yields the `data:` payload of each server-sent event in a byte stream. */
export async function* readSse(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n');
      let index: number;
      while ((index = buffer.indexOf('\n\n')) >= 0) {
        const event = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        const data = event
          .split('\n')
          .filter((l) => l.startsWith('data:'))
          .map((l) => l.slice(5).replace(/^ /, ''))
          .join('\n');
        if (data && data !== '[DONE]') yield data;
      }
    }
    const rest = (buffer + decoder.decode()).trim();
    if (rest.startsWith('data:')) {
      const data = rest.slice(5).trim();
      if (data && data !== '[DONE]') yield data;
    }
  } finally {
    reader.releaseLock();
  }
}

/** Collects one generateContent answer, whether it arrives whole or as stream chunks. */
class ResponseAccumulator {
  #text = '';
  #toolCalls: AiToolCall[] = [];
  #finish: string | undefined;
  #usage: GenerateResult['usage'];

  constructor(
    private readonly request: GenerateRequest,
    private readonly onText?: (delta: string) => void,
  ) {}

  add(payload: GeminiResponse) {
    if (payload.promptFeedback?.blockReason) {
      throw new AiProviderError('ai_blocked', 'The AI provider refused the request.');
    }
    const candidate = payload.candidates?.[0];
    if (candidate?.finishReason) this.#finish = candidate.finishReason;
    const finish = this.#finish;
    if (finish && finish !== 'STOP' && finish !== 'MAX_TOKENS') {
      throw new AiProviderError('ai_blocked', `The AI provider stopped (${finish}).`);
    }
    for (const p of candidate?.content?.parts ?? []) {
      if (p.text && !p.thought) {
        this.#text += p.text;
        this.onText?.(p.text);
      }
      if (p.functionCall && this.request.tools?.length) {
        const name = p.functionCall.name;
        if (typeof name !== 'string' || !TOOL_NAME.test(name)) {
          throw new AiProviderError(
            'ai_bad_tool_call',
            'The AI provider sent an invalid tool call.',
          );
        }
        const args = p.functionCall.args;
        this.#toolCalls.push({
          name,
          args: typeof args === 'object' && args !== null && !Array.isArray(args) ? args : {},
          ...(p.thoughtSignature ? { signature: p.thoughtSignature } : {}),
        });
      }
    }
    if (payload.usageMetadata) {
      this.#usage = {
        inputTokens: payload.usageMetadata.promptTokenCount ?? 0,
        outputTokens: payload.usageMetadata.candidatesTokenCount ?? 0,
      };
    }
  }

  finish(provider: AiProviderName, model: string): GenerateResult {
    if (this.#finish === 'MAX_TOKENS' && this.request.responseSchema) {
      throw new AiProviderError('ai_truncated', 'The AI answer was cut off.');
    }
    if (this.#text.length === 0 && this.#toolCalls.length === 0) {
      throw new AiProviderError('ai_empty', 'The AI provider sent no text.');
    }
    const result: GenerateResult = { text: this.#text, provider, model };
    if (this.#toolCalls.length > 0) result.toolCalls = this.#toolCalls;
    if (this.#usage) result.usage = this.#usage;
    if (this.request.responseSchema) {
      try {
        result.data = JSON.parse(this.#text);
      } catch (error) {
        throw new AiProviderError('ai_bad_json', 'The AI answer was not valid JSON.', error);
      }
    }
    return result;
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

  #prepare(request: GenerateRequest): Record<string, unknown> {
    if (!this.isConfigured()) {
      throw new ConfigError('GEMINI_API_KEY is not set; the AI provider is not configured.');
    }
    if (!MODEL_NAME.test(this.model)) throw new ConfigError('GEMINI_MODEL is not a valid name.');

    if (request.tools?.length && request.responseSchema) {
      throw new AppError('BAD_REQUEST', 'Tools and structured output cannot be combined.');
    }
    for (const tool of request.tools ?? []) {
      if (!TOOL_NAME.test(tool.name)) throw new AppError('BAD_REQUEST', 'Invalid tool name.');
    }
    const system = request.messages.filter((m) => m.role === 'system').map((m) => m.content);
    const contents = toGeminiContents(request.messages);
    if (contents.length === 0) throw new AppError('BAD_REQUEST', 'No prompt content.');

    const body: Record<string, unknown> = {
      contents,
      generationConfig: {
        temperature: request.temperature ?? 0,
        ...(request.maxOutputTokens ? { maxOutputTokens: request.maxOutputTokens } : {}),
        ...(request.responseSchema
          ? { responseMimeType: 'application/json', responseSchema: request.responseSchema }
          : {}),
        ...(request.thinking && thinkingConfigFor(this.model, request.thinking)
          ? { thinkingConfig: thinkingConfigFor(this.model, request.thinking) }
          : {}),
      },
    };
    if (system.length > 0) body.systemInstruction = { parts: [{ text: system.join('\n\n') }] };
    if (request.tools?.length) {
      body.tools = [
        {
          functionDeclarations: request.tools.map((t) => ({
            name: t.name,
            description: t.description,
            ...(t.parameters ? { parameters: t.parameters } : {}),
          })),
        },
      ];
      body.toolConfig = { functionCallingConfig: { mode: 'AUTO' } };
    }
    return body;
  }

  async #post(
    method: 'generateContent' | 'streamGenerateContent',
    body: Record<string, unknown>,
    request: GenerateRequest,
  ): Promise<Response> {
    const timeout = AbortSignal.timeout(this.#timeoutMs);
    const signal = request.signal ? AbortSignal.any([request.signal, timeout]) : timeout;
    const query = method === 'streamGenerateContent' ? '?alt=sse' : '';
    let response: Response;
    try {
      response = await this.#fetch(
        `${this.#baseUrl}/models/${encodeURIComponent(this.model)}:${method}${query}`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-goog-api-key': this.#apiKey! },
          body: JSON.stringify(body),
          signal,
        },
      );
    } catch (error) {
      throw abortError(error, request, timeout);
    }

    if (!response.ok) {
      // The body may echo the request; read it for nothing but discard it.
      await response.body?.cancel().catch(() => undefined);
      const config = body.generationConfig as Record<string, unknown> | undefined;
      if (response.status === 400 && config?.thinkingConfig) {
        // This model does not accept the lowered thinking setting: ask again without it.
        const { thinkingConfig: _dropped, ...rest } = config;
        void _dropped;
        return this.#post(method, { ...body, generationConfig: rest }, request);
      }
      const reason =
        response.status === 429
          ? 'ai_rate_limited'
          : response.status === 401 || response.status === 403
            ? 'ai_unauthorized'
            : 'ai_http_error';
      throw new AiProviderError(reason, `The AI provider answered HTTP ${response.status}.`);
    }
    return response;
  }

  async generate(request: GenerateRequest): Promise<GenerateResult> {
    const body = this.#prepare(request);
    const response = await this.#post('generateContent', body, request);
    let payload: GeminiResponse;
    try {
      payload = (await response.json()) as GeminiResponse;
    } catch (error) {
      if (request.signal?.aborted) throw cancelled(error);
      throw new AiProviderError('ai_bad_response', 'The AI provider sent invalid JSON.', error);
    }
    const acc = new ResponseAccumulator(request);
    acc.add(payload);
    return acc.finish(this.name, this.model);
  }

  /**
   * Streaming `generateContent` (server-sent events). Text parts are handed to `onText`
   * as they arrive; function calls, usage and the finish reason are collected and
   * returned exactly like `generate`. Structured output is not streamed.
   */
  async stream(request: GenerateRequest, onText: (delta: string) => void): Promise<GenerateResult> {
    if (request.responseSchema) {
      throw new AppError('BAD_REQUEST', 'Structured output cannot be streamed.');
    }
    const body = this.#prepare(request);
    const response = await this.#post('streamGenerateContent', body, request);
    if (!response.body) throw new AiProviderError('ai_bad_response', 'The AI stream was empty.');
    const acc = new ResponseAccumulator(request, onText);
    try {
      for await (const data of readSse(response.body)) {
        // Stop as soon as the caller cancels, even if bytes are still arriving.
        if (request.signal?.aborted) throw cancelled();
        let payload: GeminiResponse;
        try {
          payload = JSON.parse(data) as GeminiResponse;
        } catch (error) {
          throw new AiProviderError('ai_bad_response', 'The AI provider sent invalid JSON.', error);
        }
        acc.add(payload);
      }
    } catch (error) {
      // Close the upstream connection; nothing more will be read.
      void response.body.cancel().catch(() => undefined);
      if (error instanceof AiProviderError) throw error;
      if (request.signal?.aborted) throw cancelled(error);
      throw new AiProviderError('ai_unreachable', 'The AI stream was interrupted.', error);
    }
    return acc.finish(this.name, this.model);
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
