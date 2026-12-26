/**
 * TEST-ONLY helpers. Import from `@zuilt/ai/testing`; never from application code.
 * Nothing here is wired into a production code path. The scripted provider lets the
 * agent's tool-calling and structured-output handling be tested without a
 * GEMINI_API_KEY, and it says so in its name and model id.
 */
import type { AiProvider, AiToolCall, GenerateRequest, GenerateResult } from './index';

export type ScriptedReply =
  | { data: unknown }
  | { toolCalls: AiToolCall[]; text?: string }
  | { text: string }
  | { error: Error };

/** TEST-ONLY stand-in for Gemini: answers each request from a script. */
export class TestOnlyScriptedAiProvider implements AiProvider {
  readonly name = 'gemini' as const;
  readonly model = 'test-only-scripted';
  readonly requests: GenerateRequest[] = [];

  constructor(
    private readonly reply: (
      request: GenerateRequest,
      index: number,
    ) => ScriptedReply | Promise<ScriptedReply>,
    private readonly configured = true,
  ) {}

  isConfigured() {
    return this.configured;
  }

  async generate(request: GenerateRequest): Promise<GenerateResult> {
    // Snapshot (the caller keeps mutating its message list between rounds).
    this.requests.push({ ...request, messages: request.messages.map((m) => ({ ...m })) });
    const r = await this.reply(request, this.requests.length - 1);
    const base = {
      provider: this.name,
      model: this.model,
      usage: { inputTokens: 100, outputTokens: 20 },
    };
    if ('error' in r) throw r.error;
    if ('data' in r) return { ...base, text: JSON.stringify(r.data), data: r.data };
    if ('toolCalls' in r) return { ...base, text: r.text ?? '', toolCalls: r.toolCalls };
    return { ...base, text: r.text };
  }
}
