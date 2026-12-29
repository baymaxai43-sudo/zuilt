import { AiProviderError, type AiMessage, type AiProvider } from '@zuilt/ai';
import type { Sql, UserActor } from '@zuilt/db';
import { AppError } from '@zuilt/errors';
import type { Logger } from '@zuilt/logger';
import { selectQuestions, type Assessment, type ClarificationDraft } from './assessment';
import { referenceableIds, renderContextForPrompt, type AgentContext } from './context';
import { AI_NOT_CONFIGURED_COPY } from './model';
import { AGENT_TURN_SCHEMA, sanitizeTurn, type SanitizedTurn } from './output';
import { assessmentForPrompt, systemPrompt } from './prompt';
import {
  routeSpecialists,
  specialistPlan,
  toolsForSpecialists,
  getSpecialist,
  specialistLabel,
  type SpecialistName,
} from './specialists';
import {
  DEFAULT_AGENT_TOOLS,
  authorizeToolCall,
  toDeclaration,
  toolsForScope,
  type AgentTool,
} from './tools';
import {
  agentCall,
  appendMessage,
  assessConversation,
  getConversation,
  loadMessages,
  type ConversationView,
} from './service';

/**
 * One turn of the central agent (spec §6.1):
 *
 *  1. understand the request            → the model's `objective` / `intent`
 *  2. identify required information     → rule checks (assessment.ts) + the model's gaps
 *  3. retrieve existing context         → retrieveAgentContext (RLS, scope-bounded)
 *  4. find missing/contradictory info   → assessment.ts
 *  5. decide whether it blocks          → Requirement.blocking
 *  6. ask only necessary questions      → selectQuestions (≤3, blocking first, no repeats)
 *  7. save reusable answers correctly   → private.answer_agent_clarification (own scope)
 *  8. continue when satisfied           → later turns see the saved answers
 *
 * Without an AI key the turn still stores the message and the rule checks, and says
 * plainly that no AI reply was written. AI turns are rate limited per user and
 * workspace (private.begin_ai_call) and recorded in ai_usage_events. Nothing here
 * performs an external action.
 */

export interface AgentDeps {
  sql: Sql;
  actor: UserActor;
  ai: AiProvider;
  logger?: Logger;
  /**
   * Tool registry; defaults to the read-only M6 tools. Only tools a selected specialist
   * declares in its `toolAccess` are offered (M7).
   */
  tools?: AgentTool[];
}

export type TurnOutcome =
  | { status: 'replied'; messageId: string }
  | { status: 'not_configured'; messageId: string }
  | { status: 'failed'; messageId: string; reason: string };

const MAX_TOOL_ROUNDS = 2;
const MAX_TOOL_CALLS_PER_ROUND = 4;
const HISTORY_MESSAGES = 20;
const HISTORY_CHARS = 12_000;
const TOOL_RESULT_CHARS = 8_000;

const assessmentPayload = (a: Assessment) => ({
  requirements: a.requirements,
  blocked: a.blocked,
});

export async function addQuestions(
  deps: AgentDeps,
  conversationId: string,
  messageId: string,
  questions: ClarificationDraft[],
) {
  if (questions.length === 0) return [];
  return agentCall(deps.sql, deps.actor, async (tx) => {
    const [row] = await tx<{ ids: string[] }[]>`
      select private.add_agent_clarifications(${conversationId}, ${messageId},
        ${tx.json(questions as never)}) as ids`;
    return row!.ids;
  });
}

function historyForPrompt(
  messages: { role: string; kind: string; content: string }[],
): AiMessage[] {
  const recent = messages.slice(-HISTORY_MESSAGES);
  const out: AiMessage[] = [];
  let chars = 0;
  for (let i = recent.length - 1; i >= 0; i--) {
    const m = recent[i]!;
    const content = m.kind === 'notice' ? `[ZUILT notice] ${m.content}` : m.content;
    if (chars + content.length > HISTORY_CHARS) break;
    chars += content.length;
    out.unshift({ role: m.role === 'user' ? 'user' : 'assistant', content });
  }
  return out;
}

/** Tells the model which specialists were selected and which cannot run yet (M7). */
export function workPlanForPrompt(specialists: readonly SpecialistName[]): string {
  const now = specialists.filter((n) => getSpecialist(n).runnable).map(specialistLabel);
  const later = specialists.filter((n) => !getSpecialist(n).runnable).map(specialistLabel);
  return [
    'WORK PLAN (set by ZUILT, not the user):',
    `- running in the background after this reply: ${now.join(', ') || 'none'}. Their results appear in Activity; do not state their results yourself.`,
    later.length
      ? `- requested but NOT available in this version: ${later.join(', ')}. Say plainly that this work cannot be done yet; never claim it was done or invent its results.`
      : '- nothing requested is unavailable.',
  ].join('\n');
}

export function failureReason(error: unknown): string {
  if (error instanceof AiProviderError) return error.reason;
  if (error instanceof AppError && error.code === 'CONFIG_ERROR') return 'ai_not_configured';
  return 'internal_error';
}

export const FAILURE_COPY: Record<string, string> = {
  ai_rate_limited: 'the AI service is busy right now',
  ai_timeout: 'the AI service took too long to answer',
  ai_unreachable: 'the AI service could not be reached',
  ai_unauthorized: 'the AI service refused this deployment’s key',
  ai_blocked: 'the AI service declined to answer this message',
};

/**
 * Store the user's message and produce the assistant's answer (or an honest notice).
 * Returns the conversation and what happened; the caller re-reads the detail view.
 */
export async function sendAgentMessage(
  deps: AgentDeps,
  workspaceId: string,
  conversationId: string,
  content: string,
): Promise<{ conversation: ConversationView; outcome: TurnOutcome }> {
  const conversation = await getConversation(deps.sql, deps.actor, workspaceId, conversationId);
  const scope = conversation.campaign ? 'campaign' : 'workspace';
  const configured = deps.ai.isConfigured();

  // Rate limit before anything is stored, so a refused turn leaves no trace.
  let usageId: string | null = null;
  if (configured) {
    usageId = await agentCall(deps.sql, deps.actor, async (tx) => {
      const [row] = await tx<{ id: string }[]>`
        select private.begin_ai_call(${conversationId}, ${deps.ai.name}, ${deps.ai.model}) as id`;
      return row!.id;
    });
  }

  let history: Awaited<ReturnType<typeof loadMessages>>;
  try {
    history = await agentCall(deps.sql, deps.actor, async (tx) => {
      const before = await loadMessages(tx, conversationId, HISTORY_MESSAGES * 3);
      await appendMessage(tx, conversationId, {
        role: 'user',
        kind: 'text',
        content,
        generatedBy: 'user',
      });
      return before;
    });
  } catch (error) {
    if (usageId) await finish(deps, usageId, 'failed', 'storage_error', 0, null);
    throw error;
  }

  const { context, assessment } = await assessConversation(deps.sql, deps.actor, conversation);
  const ruleQuestions = selectQuestions(assessment.questions);

  if (!configured) {
    const messageId = await agentCall(deps.sql, deps.actor, (tx) =>
      appendMessage(tx, conversationId, {
        role: 'assistant',
        kind: 'notice',
        generatedBy: 'rules',
        content: AI_NOT_CONFIGURED_COPY,
        payload: { aiConfigured: false, assessment: assessmentPayload(assessment) },
      }),
    );
    await addQuestions(deps, conversationId, messageId, ruleQuestions);
    return { conversation, outcome: { status: 'not_configured', messageId } };
  }

  const selectedSpecialists = routeSpecialists(content);
  let calls = 0;
  const tokens = { input: 0, output: 0 };
  const toolsUsed: string[] = [];
  try {
    const userText = [
      ...history.filter((m) => m.role === 'user').map((m) => m.content),
      content,
    ].join('\n');
    const messages: AiMessage[] = [
      { role: 'system', content: systemPrompt(scope) },
      {
        role: 'system',
        content: `CONTEXT\n${renderContextForPrompt(context)}\n\n${assessmentForPrompt(
          assessment,
          ruleQuestions,
        )}`,
      },
      { role: 'system', content: workPlanForPrompt(selectedSpecialists) },
      ...historyForPrompt(history),
      { role: 'user', content },
    ];

    const track = (usage?: { inputTokens: number; outputTokens: number }) => {
      calls++;
      tokens.input += usage?.inputTokens ?? 0;
      tokens.output += usage?.outputTokens ?? 0;
    };

    // Tool phase (read-only tools of the selected specialists, within this scope), then
    // one structured answer. The same selection becomes the background plan (M7).
    const tools = toolsForScope(
      toolsForSpecialists(deps.tools ?? DEFAULT_AGENT_TOOLS, selectedSpecialists),
      scope,
    );
    if (tools.length > 0) {
      for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
        const result = await deps.ai.generate({
          messages,
          tools: tools.map(toDeclaration),
          maxOutputTokens: 1024,
        });
        track(result.usage);
        const requested = (result.toolCalls ?? []).slice(0, MAX_TOOL_CALLS_PER_ROUND);
        if (requested.length === 0) break;
        messages.push({ role: 'assistant', content: '', toolCalls: requested });
        for (const call of requested) {
          const output = await runTool(deps, tools, call.name, call.args, {
            scope,
            context,
            conversation,
          });
          toolsUsed.push(call.name);
          messages.push({ role: 'tool', toolName: call.name, content: output });
        }
      }
    }

    const final = await deps.ai.generate({
      messages,
      responseSchema: AGENT_TURN_SCHEMA,
      maxOutputTokens: 2048,
      temperature: 0.2,
    });
    track(final.usage);
    const turn = sanitizeTurn(final.data, {
      scope,
      userText,
      referenceable: referenceableIds(context),
    });
    const questions = selectQuestions([...ruleQuestions, ...turn.questions]);
    const messageId = await persistReply(deps, conversationId, turn, assessment, {
      objective: content,
      specialists: selectedSpecialists,
      usageId: usageId!,
      provider: final.provider,
      model: final.model,
      toolsUsed,
    });
    await addQuestions(deps, conversationId, messageId, questions);
    await finish(deps, usageId!, 'succeeded', null, calls, tokens);
    deps.logger?.info('agent turn completed', {
      conversationId,
      aiCalls: calls,
      questions: questions.length,
      proposals: turn.proposals.length,
      droppedProposals: turn.droppedProposals,
    });
    return { conversation, outcome: { status: 'replied', messageId } };
  } catch (error) {
    const reason = failureReason(error);
    await finish(deps, usageId!, 'failed', reason, calls, tokens);
    deps.logger?.warn('agent turn failed', { conversationId, reason, err: error });
    if (!(error instanceof AiProviderError) && reason === 'internal_error') throw error;
    const messageId = await agentCall(deps.sql, deps.actor, (tx) =>
      appendMessage(tx, conversationId, {
        role: 'assistant',
        kind: 'notice',
        generatedBy: 'system',
        content: `The assistant could not answer just now (${
          FAILURE_COPY[reason] ?? 'its answer could not be used'
        }). Your message is kept, but nothing else was saved from this attempt. Send it again in a moment.`,
        payload: { failure: reason, assessment: assessmentPayload(assessment) },
      }),
    );
    await addQuestions(deps, conversationId, messageId, ruleQuestions);
    return { conversation, outcome: { status: 'failed', messageId, reason } };
  }
}

async function finish(
  deps: AgentDeps,
  usageId: string,
  status: 'succeeded' | 'failed',
  reason: string | null,
  calls: number,
  tokens: { input: number; output: number } | null,
) {
  await agentCall(
    deps.sql,
    deps.actor,
    (tx) => tx`select private.finish_ai_call(${usageId}, ${status}, ${reason},
      ${Math.min(calls, 20)}, ${tokens?.input ?? null}, ${tokens?.output ?? null})`,
  ).catch((error: unknown) => deps.logger?.error('could not record AI usage', { err: error }));
}

async function runTool(
  deps: AgentDeps,
  tools: AgentTool[],
  name: string,
  args: Record<string, unknown>,
  ctx: { scope: 'workspace' | 'campaign'; context: AgentContext; conversation: ConversationView },
): Promise<string> {
  const tool = tools.find((t) => t.name === name);
  if (!tool) return JSON.stringify({ error: 'unknown_tool' });
  const campaign = ctx.context.scope === 'campaign' ? ctx.context.campaign.campaign : null;
  const decision = authorizeToolCall(tool, ctx.scope, campaign);
  if (decision.decision !== 'execute') {
    return JSON.stringify({ error: decision.decision, reason: decision.reason });
  }
  const parsed = tool.input.safeParse(args);
  if (!parsed.success) return JSON.stringify({ error: 'invalid_arguments' });
  try {
    const result = await tool.run(parsed.data, {
      sql: deps.sql,
      actor: deps.actor,
      workspaceId: ctx.conversation.workspaceId,
      campaignId: ctx.conversation.campaign?.id ?? null,
      context: ctx.context,
    });
    const text = JSON.stringify(result ?? {});
    return text.length > TOOL_RESULT_CHARS
      ? JSON.stringify({ truncated: true, partial: text.slice(0, TOOL_RESULT_CHARS) })
      : text;
  } catch (error) {
    // A failed tool never fails the turn; the model is told and answers without it.
    deps.logger?.warn('agent tool failed', { tool: name, err: error });
    const code = error instanceof AppError ? error.code : 'TOOL_FAILED';
    return JSON.stringify({ error: code === 'NOT_FOUND' ? 'not_found' : 'tool_failed' });
  }
}

async function persistReply(
  deps: AgentDeps,
  conversationId: string,
  turn: SanitizedTurn,
  assessment: Assessment,
  meta: {
    usageId: string;
    provider: string;
    model: string;
    toolsUsed: string[];
    objective: string;
    specialists: SpecialistName[];
  },
): Promise<string> {
  return agentCall(deps.sql, deps.actor, async (tx) => {
    // M7: record the orchestration plan; the database queues the runnable specialists
    // for the background worker in this same transaction.
    const plan = specialistPlan(meta.specialists);
    const [execution] = await tx<{ id: string }[]>`
      select private.record_agent_execution(${conversationId}, ${meta.objective},
        ${meta.specialists as string[]}::text[]) as id`;
    const id = await appendMessage(tx, conversationId, {
      role: 'assistant',
      kind: 'reply',
      generatedBy: 'ai',
      content: turn.reply,
      provider: meta.provider,
      model: meta.model,
      usageId: meta.usageId,
      payload: {
        objective: turn.objective,
        intent: turn.intent,
        assessment: assessmentPayload(assessment),
        aiNotedGaps: turn.aiGaps,
        references: turn.references,
        toolsUsed: [...new Set(meta.toolsUsed)],
        droppedSuggestions: turn.droppedProposals,
        orchestration: { executionId: execution!.id, steps: plan },
      },
    });
    if (turn.proposals.length > 0) {
      await tx`select private.add_agent_proposals(${conversationId}, ${id},
        ${tx.json(turn.proposals as never)})`;
    }
    return id;
  });
}
