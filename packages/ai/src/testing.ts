/**
 * TEST-ONLY helpers. Import from `@zuilt/ai/testing`; never from application code.
 * Nothing here is wired into a production code path. The scripted provider lets the
 * agent's tool-calling, streaming and structured-output handling be tested without a
 * GEMINI_API_KEY, and it says so in its name and model id.
 */
import { AiProviderError } from './index';
import type { AiProvider, AiToolCall, GenerateRequest, GenerateResult } from './index';

export type ScriptedReply =
  | { data: unknown }
  | { toolCalls: AiToolCall[]; text?: string }
  | { text: string }
  | { error: Error }
  /** Stream `text` (if any), then wait until the request is aborted (tests Stop/cancel). */
  | { hang: true; text?: string };

export interface ScriptedOptions {
  /** Offer `stream()` (default true). False tests the non-streaming fallback. */
  streaming?: boolean;
  /** Characters per streamed chunk (default 6). */
  chunkSize?: number;
  /** Wait between streamed chunks, ms (default 0). */
  chunkDelayMs?: number;
}

const wait = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(new AiProviderError('ai_cancelled', 'cancelled'));
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        reject(new AiProviderError('ai_cancelled', 'cancelled'));
      },
      { once: true },
    );
  });

/** TEST-ONLY stand-in for Gemini: answers each request from a script. */
export class TestOnlyScriptedAiProvider implements AiProvider {
  readonly name = 'gemini' as const;
  readonly model = 'test-only-scripted';
  readonly requests: GenerateRequest[] = [];
  /** How many requests used `stream()`. */
  streamed = 0;
  readonly stream?: AiProvider['stream'];

  constructor(
    private readonly reply: (
      request: GenerateRequest,
      index: number,
    ) => ScriptedReply | Promise<ScriptedReply>,
    private readonly configured = true,
    private readonly options: ScriptedOptions = {},
  ) {
    if (options.streaming !== false) this.stream = (r, onText) => this.#stream(r, onText);
  }

  isConfigured() {
    return this.configured;
  }

  async #next(request: GenerateRequest): Promise<ScriptedReply> {
    // Snapshot (the caller keeps mutating its message list between rounds).
    this.requests.push({ ...request, messages: request.messages.map((m) => ({ ...m })) });
    return this.reply(request, this.requests.length - 1);
  }

  #base() {
    return {
      provider: this.name,
      model: this.model,
      usage: { inputTokens: 100, outputTokens: 20 },
    };
  }

  async generate(request: GenerateRequest): Promise<GenerateResult> {
    const r = await this.#next(request);
    const base = this.#base();
    if ('error' in r) throw r.error;
    if ('hang' in r) {
      await wait(60_000, request.signal);
      throw new AiProviderError('ai_timeout', 'timed out');
    }
    if ('data' in r) return { ...base, text: JSON.stringify(r.data), data: r.data };
    if ('toolCalls' in r) return { ...base, text: r.text ?? '', toolCalls: r.toolCalls };
    return { ...base, text: r.text };
  }

  async #stream(request: GenerateRequest, onText: (delta: string) => void) {
    this.streamed++;
    const r = await this.#next(request);
    const base = this.#base();
    if ('error' in r) throw r.error;
    if ('data' in r) throw new Error('scripted: structured output cannot be streamed');
    const text = 'text' in r ? (r.text ?? '') : '';
    const size = this.options.chunkSize ?? 6;
    for (let i = 0; i < text.length; i += size) {
      if (request.signal?.aborted) throw new AiProviderError('ai_cancelled', 'cancelled');
      onText(text.slice(i, i + size));
      if (this.options.chunkDelayMs) await wait(this.options.chunkDelayMs, request.signal);
    }
    if ('hang' in r) {
      await wait(60_000, request.signal);
      throw new AiProviderError('ai_timeout', 'timed out');
    }
    if ('toolCalls' in r) return { ...base, text, toolCalls: r.toolCalls };
    return { ...base, text };
  }
}
