import {
  AiProviderError,
  generateStreaming,
  isAiCancelled,
  type AiMessage,
  type AiProvider,
  type AiToolCall,
} from '@zuilt/ai';
import type { Sql, Tx, UserActor } from '@zuilt/db';
import { AppError } from '@zuilt/errors';
import { GroundingIndex } from '@zuilt/identity';
import type { Logger } from '@zuilt/logger';
import { selectQuestions, type Assessment } from '../assessment';
import { renderContextForPrompt } from '../context';
import { addQuestions, FAILURE_COPY, failureReason, type TurnOutcome } from '../engine';
import { AI_NOT_CONFIGURED_COPY } from '../model';
import { assessmentForPrompt } from '../prompt';
import {
  agentCall,
  appendMessage,
  assessConversation,
  getConversation,
  type ConversationView,
} from '../service';
import { routeSpecialists, specialistPlan } from '../specialists';
import { proposeAction, type ActionView } from './actions';
import { buildBriefing, renderBriefingForPrompt, type Briefing } from './briefing';
import {
  addChatMemory,
  loadMemories,
  MEMORY_BODY_MAX,
  MEMORY_KINDS,
  renderMemoriesForPrompt,
  type MemoryKind,
  type MemoryView,
} from './memory';
import { assistantSystemPrompt, SUMMARY_PROMPT } from './prompt';
import { reviewReply, type RemovedClaim } from './reply';
import {
  assistantDeclarations,
  findAssistantTool,
  toolFailureReason,
  ToolRefusal,
  type AssistantToolContext,
} from './tools';
import { runningTurns, type TurnRegistry } from './turns';

/**
 * One turn of the personal assistant:
 *
 *  1. rate limit (private.begin_ai_call: per member per minute/day, per workspace per day,
 *     one turn at a time per conversation), store the member's message
 *  2. gather context: scope-bounded records (RLS), the member's memory, the briefing,
 *     ZUILT's rule checks, and a summary of older messages when the thread is long
 *  3. tool loop, streamed: the model reads records with read tools; action tools become
 *     proposals (confirm cards) or, on an Autopilot campaign, run and are recorded;
 *     `remember` saves the member's own stated preferences
 *  4. ground the reply (claims about the member that no record supports are removed),
 *     store it with what was used, queue background specialists (M7), record usage
 *
 * Stop: the turn's AbortSignal (Stop button or a closed stream) aborts the AI request
 * and any further tool calls; what was written so far is kept and marked stopped.
 */

export interface AssistantDeps {
  sql: Sql;
  actor: UserActor;
  ai: AiProvider;
  logger?: Logger;
  registry?: TurnRegistry;
}

export type AssistantEvent =
  | { type: 'start'; conversationId: string; userMessageId: string }
  /** One quiet line saying what the assistant is doing right now (shown until text arrives). */
  | { type: 'status'; text: string }
  | { type: 'delta'; text: string }
  | { type: 'tool'; name: string; label: string; status: 'running' | 'done' | 'failed' }
  | { type: 'action'; action: ActionView }
  | { type: 'memory'; memory: MemoryView }
  | {
      type: 'done';
      outcome: AssistantOutcome;
      messageId: string;
      content: string;
      removedClaims: RemovedClaim[];
    };

export type AssistantOutcome = TurnOutcome | { status: 'cancelled'; messageId: string };

export interface AssistantTurnResult {
  conversation: ConversationView;
  outcome: AssistantOutcome;
}

export const ASSISTANT_LIMITS = {
  maxRounds: 3,
  maxCallsPerRound: 4,
  maxReadCallsPerTurn: 12,
  maxActionsPerTurn: 3,
  maxMemoriesPerTurn: 5,
  toolResultChars: 8000,
  recentMessages: 12,
  historyChars: 12_000,
  /** Memories put in the opening context (the most recent first). */
  memoriesInPrompt: 40,
  /** Summarise once this many messages sit outside the recent window, unsummarised. */
  summarizeAfter: 12,
  replyMaxChars: 7000,
} as const;

interface HistoryRow {
  seq: number;
  role: 'user' | 'assistant';
  kind: 'text' | 'reply' | 'notice';
  content: string;
}

const clip = (v: string, max: number) => (v.length > max ? `${v.slice(0, max - 1)}…` : v);

function historyMessages(rows: HistoryRow[]): AiMessage[] {
  const out: AiMessage[] = [];
  let chars = 0;
  for (let i = rows.length - 1; i >= 0; i--) {
    const m = rows[i]!;
    const content = m.kind === 'notice' ? `[ZUILT notice] ${m.content}` : m.content;
    if (chars + content.length > ASSISTANT_LIMITS.historyChars) break;
    chars += content.length;
    out.unshift({ role: m.role === 'user' ? 'user' : 'assistant', content });
  }
  return out;
}

const transcript = (rows: HistoryRow[]) =>
  rows
    .map((m) => `${m.role === 'user' ? 'Member' : 'Assistant'}: ${clip(m.content, 1500)}`)
    .join('\n');

/** Whether the unsummarised older part of a thread should be summarised now (pure). */
export function needsSummary(unsummarisedOlder: number): boolean {
  return unsummarisedOlder >= ASSISTANT_LIMITS.summarizeAfter;
}

async function finishUsage(
  deps: AssistantDeps,
  usageId: string,
  status: 'succeeded' | 'failed',
  reason: string | null,
  calls: number,
  tokens: { input: number; output: number },
) {
  await agentCall(
    deps.sql,
    deps.actor,
    (tx) => tx`select private.finish_ai_call(${usageId}, ${status}, ${reason},
      ${Math.min(calls, 20)}, ${tokens.input}, ${tokens.output})`,
  ).catch((error: unknown) => deps.logger?.error('could not record AI usage', { err: error }));
}

const assessmentPayload = (a: Assessment) => ({ requirements: a.requirements, blocked: a.blocked });

export async function runAssistantTurn(
  deps: AssistantDeps,
  workspaceId: string,
  conversationId: string,
  content: string,
  opts: { signal?: AbortSignal; emit?: (event: AssistantEvent) => void; now?: Date } = {},
): Promise<AssistantTurnResult> {
  const emit = opts.emit ?? (() => undefined);
  const now = opts.now ?? new Date();
  const conversation = await getConversation(deps.sql, deps.actor, workspaceId, conversationId);
  const scope = conversation.campaign ? 'campaign' : 'workspace';
  const campaignId = conversation.campaign?.id ?? null;

  if (!deps.ai.isConfigured()) {
    const userMessageId = await agentCall(deps.sql, deps.actor, (tx) =>
      appendMessage(tx, conversationId, {
        role: 'user',
        kind: 'text',
        content,
        generatedBy: 'user',
      }),
    );
    emit({ type: 'start', conversationId, userMessageId });
    const { assessment } = await assessConversation(deps.sql, deps.actor, conversation);
    const messageId = await agentCall(deps.sql, deps.actor, (tx) =>
      appendMessage(tx, conversationId, {
        role: 'assistant',
        kind: 'notice',
        generatedBy: 'rules',
        content: AI_NOT_CONFIGURED_COPY,
        payload: { aiConfigured: false, assessment: assessmentPayload(assessment) },
      }),
    );
    await addQuestions(deps, conversationId, messageId, selectQuestions(assessment.questions));
    const outcome = { status: 'not_configured' as const, messageId };
    emit({ type: 'done', outcome, messageId, content: AI_NOT_CONFIGURED_COPY, removedClaims: [] });
    return { conversation, outcome };
  }

  // Rate limit before anything is stored, so a refused turn leaves no trace.
  const usageId = await agentCall(deps.sql, deps.actor, async (tx) => {
    const [row] = await tx<{ id: string }[]>`
      select private.begin_ai_call(${conversationId}, ${deps.ai.name}, ${deps.ai.model}) as id`;
    return row!.id;
  });
  const registry = deps.registry ?? runningTurns;
  const controller = registry.start(conversationId, deps.actor.userId);
  const signal = opts.signal
    ? AbortSignal.any([opts.signal, controller.signal])
    : controller.signal;
  const tokens = { input: 0, output: 0 };
  let calls = 0;
  let reply = '';

  const t0 = Date.now();
  const timings: Record<string, number> = {};
  const mark = (phase: string) => {
    timings[phase] = Date.now() - t0;
  };
  let summaryJob: { rows: HistoryRow[]; summary: string | null } | null = null;

  try {
    // Everything the opening needs is read at once: the thread, the member's records,
    // memory and (on a new chat) the briefing. The member's message is stored in the
    // same round trip as the thread is read.
    const isNew = conversation.messageCount === 0;
    const historyAndStore = agentCall(deps.sql, deps.actor, async (tx) => {
      const loaded = await loadHistory(tx, conversationId);
      const userMessageId = await appendMessage(tx, conversationId, {
        role: 'user',
        kind: 'text',
        content,
        generatedBy: 'user',
      });
      return { loaded, userMessageId };
    });
    const reads = Promise.all([
      assessConversation(deps.sql, deps.actor, conversation),
      agentCall(deps.sql, deps.actor, (tx) =>
        loadMemories(tx, workspaceId, ASSISTANT_LIMITS.memoriesInPrompt),
      ),
      isNew
        ? buildBriefing(deps.sql, deps.actor, workspaceId, campaignId, now).catch(
            (error: unknown): Briefing | null => {
              deps.logger?.warn('briefing unavailable', { err: error });
              return null;
            },
          )
        : Promise.resolve(null),
    ]);
    // Never leave a rejected read unobserved while the store is awaited.
    reads.catch(() => undefined);
    let loaded: { rows: HistoryRow[]; summary: string | null; through: number | null };
    let userMessageId: string;
    try {
      ({ loaded, userMessageId } = await historyAndStore);
    } catch (error) {
      await finishUsage(deps, usageId, 'failed', 'storage_error', 0, tokens);
      throw error;
    }
    mark('stored');
    emit({ type: 'start', conversationId, userMessageId });
    emit({
      type: 'status',
      text: content.startsWith('Attached my CV') ? 'Reading your CV…' : 'Reading your profile…',
    });

    const track = (usage?: { inputTokens: number; outputTokens: number }) => {
      calls++;
      tokens.input += usage?.inputTokens ?? 0;
      tokens.output += usage?.outputTokens ?? 0;
    };
    const userText = [
      ...loaded.rows.filter((m) => m.role === 'user').map((m) => m.content),
      content,
    ].join('\n');

    try {
      const [{ context, assessment }, memories, briefing] = await reads;
      mark('context');
      const ruleQuestions = selectQuestions(assessment.questions);

      // Long threads: keep the last messages verbatim; the older part is summarised AFTER
      // the reply (never on the way to the first word) and used from the next turn on.
      const recent = loaded.rows.slice(-ASSISTANT_LIMITS.recentMessages);
      const older = loaded.rows.slice(0, -ASSISTANT_LIMITS.recentMessages);
      const unsummarised = older.filter((m) => loaded.through === null || m.seq > loaded.through);
      const summary = loaded.summary;
      if (needsSummary(unsummarised.length)) summaryJob = { rows: unsummarised, summary };

      const contextText = renderContextForPrompt(context);
      const memoryText = renderMemoriesForPrompt(memories);
      const briefingText = briefing ? renderBriefingForPrompt(briefing) : '';
      const specialists = routeSpecialists(content);
      const messages: AiMessage[] = [
        {
          role: 'system',
          content: assistantSystemPrompt({
            scope,
            campaignName: conversation.campaign?.name ?? null,
            today: now.toISOString().slice(0, 10),
            newConversation: loaded.rows.length === 0,
          }),
        },
        {
          role: 'system',
          content: `CONTEXT\n${contextText}\n\n${assessmentForPrompt(assessment, ruleQuestions)}`,
        },
        { role: 'system', content: [memoryText, briefingText].filter(Boolean).join('\n\n') },
        ...(summary
          ? [
              {
                role: 'system' as const,
                content: `EARLIER IN THIS CONVERSATION (summary)\n${summary}`,
              },
            ]
          : []),
        // Older messages not yet in the summary still go in (the character budget caps them).
        ...historyMessages(summary ? recent : [...unsummarised, ...recent]),
        { role: 'user', content },
      ];

      // Grounding pool: everything ZUILT knows that the reply may draw on.
      const pool: string[] = [contextText, memoryText, briefingText, userText, summary ?? ''];
      const toolsUsed: string[] = [];
      const actionIds: string[] = [];
      const memoryIds: string[] = [];
      let lookups = 0;
      let memorySaves = 0;
      const toolCtx: AssistantToolContext & { logger?: Logger } = {
        sql: deps.sql,
        actor: deps.actor,
        ai: deps.ai,
        workspaceId,
        conversationId,
        campaignId,
        userText,
        logger: deps.logger,
      };

      const handleCall = async (call: AiToolCall): Promise<string> => {
        if (signal.aborted) throw new AiProviderError('ai_cancelled', 'cancelled');
        if (call.name === 'remember') {
          if (memorySaves >= ASSISTANT_LIMITS.maxMemoriesPerTurn) {
            return JSON.stringify({ error: 'too_many_memories' });
          }
          const kind = MEMORY_KINDS.includes(call.args.kind as MemoryKind)
            ? (call.args.kind as MemoryKind)
            : 'preference';
          const statement = String(call.args.statement ?? '')
            .replace(/\s+/g, ' ')
            .trim();
          const evidence = String(call.args.evidence ?? '').trim();
          if (!statement || statement.length > MEMORY_BODY_MAX) {
            return JSON.stringify({ error: 'invalid_memory' });
          }
          if (evidence.length < 3 || !new GroundingIndex(userText).has(evidence)) {
            return JSON.stringify({
              error: 'evidence_not_from_member',
              note: 'Only remember what the member said, quoting their exact words.',
            });
          }
          try {
            const memory = await addChatMemory(deps.sql, deps.actor, workspaceId, conversationId, {
              kind,
              body: statement,
              evidence: clip(evidence, 1000),
            });
            memorySaves++;
            memoryIds.push(memory.id);
            toolsUsed.push('remember');
            emit({ type: 'memory', memory });
            return JSON.stringify({ status: 'remembered', memoryId: memory.id });
          } catch (error) {
            return JSON.stringify({ error: toolFailureReason(error) });
          }
        }

        const tool = findAssistantTool(call.name);
        if (!tool || !tool.scopes.includes(scope)) {
          return JSON.stringify({ error: 'unknown_tool' });
        }
        toolsUsed.push(tool.name);
        if (tool.kind === 'read') {
          if (lookups >= ASSISTANT_LIMITS.maxReadCallsPerTurn) {
            return JSON.stringify({
              error: 'too_many_lookups',
              note: 'Answer with what you have.',
            });
          }
          lookups++;
          emit({ type: 'status', text: `${tool.label}…` });
          emit({ type: 'tool', name: tool.name, label: tool.label, status: 'running' });
          try {
            const parsed = tool.input.safeParse(call.args);
            if (!parsed.success) {
              emit({ type: 'tool', name: tool.name, label: tool.label, status: 'failed' });
              return JSON.stringify({ error: 'invalid_arguments' });
            }
            const text = JSON.stringify((await tool.run(parsed.data, toolCtx)) ?? {});
            pool.push(text);
            emit({ type: 'tool', name: tool.name, label: tool.label, status: 'done' });
            return text.length > ASSISTANT_LIMITS.toolResultChars
              ? JSON.stringify({
                  truncated: true,
                  partial: text.slice(0, ASSISTANT_LIMITS.toolResultChars),
                })
              : text;
          } catch (error) {
            emit({ type: 'tool', name: tool.name, label: tool.label, status: 'failed' });
            deps.logger?.warn('assistant tool failed', { tool: tool.name, err: error });
            return JSON.stringify({
              error: toolFailureReason(error),
              ...(error instanceof ToolRefusal ? { message: error.message } : {}),
            });
          }
        }

        if (actionIds.length >= ASSISTANT_LIMITS.maxActionsPerTurn) {
          return JSON.stringify({
            error: 'too_many_actions',
            note: 'Propose the rest after the member has seen these.',
          });
        }
        try {
          const proposed = await proposeAction(toolCtx, tool, call.args);
          if (proposed.view) {
            actionIds.push(proposed.view.id);
            emit({ type: 'action', action: proposed.view });
            pool.push(proposed.view.summary, proposed.view.outcome ?? '');
          }
          return JSON.stringify(proposed.toolResult);
        } catch (error) {
          deps.logger?.warn('assistant action refused', { tool: tool.name, err: error });
          return JSON.stringify({
            error: toolFailureReason(error),
            message:
              error instanceof ToolRefusal || (error instanceof AppError && error.expose)
                ? error.message
                : 'It could not be proposed.',
          });
        }
      };

      const declarations = assistantDeclarations(scope);
      const onText = (delta: string) => {
        reply += delta;
        emit({ type: 'delta', text: delta });
      };
      let finished = false;
      emit({ type: 'status', text: 'Thinking…' });
      mark('model_start');
      const firstText = (delta: string) => {
        if (timings.first_text === undefined && delta.trim()) mark('first_text');
        onText(delta);
      };
      for (let round = 0; round < ASSISTANT_LIMITS.maxRounds && !finished; round++) {
        if (reply && !reply.endsWith('\n')) onText('\n\n');
        const before = reply;
        const result = await generateStreaming(
          deps.ai,
          {
            messages,
            tools: declarations,
            maxOutputTokens: 2048,
            temperature: 0.3,
            thinking: 'low',
            signal,
          },
          firstText,
        );
        track(result.usage);
        const requested = (result.toolCalls ?? []).slice(0, ASSISTANT_LIMITS.maxCallsPerRound);
        if (requested.length === 0) {
          finished = true;
          break;
        }
        messages.push({
          role: 'assistant',
          content: reply.slice(before.length).trim(),
          toolCalls: requested,
        });
        // Lookups run together (they only read); anything that saves or proposes runs one at
        // a time so limits and confirm cards stay exact. Results keep the order asked in.
        const isRead = (name: string) => findAssistantTool(name)?.kind === 'read';
        const results: string[] = new Array(requested.length);
        await Promise.all(
          requested.map(async (call, i) => {
            if (isRead(call.name)) results[i] = await handleCall(call);
          }),
        );
        for (const [i, call] of requested.entries()) {
          if (!isRead(call.name)) results[i] = await handleCall(call);
        }
        requested.forEach((call, i) => {
          messages.push({ role: 'tool', toolName: call.name, content: results[i] ?? '' });
        });
      }
      if (!finished) {
        // Out of rounds: one last answer without tools.
        if (reply && !reply.endsWith('\n')) onText('\n\n');
        const result = await generateStreaming(
          deps.ai,
          { messages, maxOutputTokens: 2048, temperature: 0.3, thinking: 'low', signal },
          firstText,
        );
        track(result.usage);
      }

      let draft = reply.trim();
      if (!draft && actionIds.length > 0) {
        draft = 'Here’s what I can do — check the details below and confirm when you’re happy.';
      }
      if (!draft) throw new AiProviderError('ai_empty', 'The AI provider sent no text.');
      const reviewed = reviewReply(draft, pool.join('\n'));
      const finalText =
        clip(reviewed.text, ASSISTANT_LIMITS.replyMaxChars) ||
        'I couldn’t verify what I was about to say against your information, so I left it out. Could you tell me a bit more?';

      const messageId = await agentCall(deps.sql, deps.actor, async (tx) => {
        const [execution] = await tx<{ id: string }[]>`
          select private.record_agent_execution(${conversationId}, ${content},
            ${specialists as string[]}::text[]) as id`;
        return appendMessage(tx, conversationId, {
          role: 'assistant',
          kind: 'reply',
          generatedBy: 'ai',
          content: finalText,
          provider: deps.ai.name,
          model: deps.ai.model,
          usageId,
          payload: {
            assistant: true,
            assessment: assessmentPayload(assessment),
            toolsUsed: [...new Set(toolsUsed)],
            actionIds,
            memoryIds,
            removedClaims: reviewed.removed,
            summaryUsed: Boolean(summary),
            orchestration: { executionId: execution!.id, steps: specialistPlan(specialists) },
          },
        });
      });
      // Rule questions were worked out for the chat's scope at the start of the turn; when the
      // turn set up this chat's campaign the scope changed, so they are not stored.
      if (toolCtx.campaignId === campaignId) {
        await addQuestions(deps, conversationId, messageId, ruleQuestions);
      }
      await finishUsage(deps, usageId, 'succeeded', null, calls, tokens);
      mark('done');
      deps.logger?.info('assistant turn completed', {
        conversationId,
        timingsMs: timings,
        aiCalls: calls,
        tools: toolsUsed.length,
        actions: actionIds.length,
        memories: memoryIds.length,
        removedClaims: reviewed.removed.length,
      });
      const outcome = { status: 'replied' as const, messageId };
      emit({
        type: 'done',
        outcome,
        messageId,
        content: finalText,
        removedClaims: reviewed.removed,
      });
      // Off the reply's path: the member already has the answer.
      if (summaryJob) void summarise(deps, conversationId, summaryJob);
      return { conversation, outcome };
    } catch (error) {
      const cancelled = isAiCancelled(error) || signal.aborted;
      const reason = cancelled ? 'cancelled' : failureReason(error);
      await finishUsage(deps, usageId, 'failed', reason, calls, tokens);
      if (!cancelled)
        deps.logger?.warn('assistant turn failed', { conversationId, reason, err: error });
      if (!cancelled && !(error instanceof AiProviderError) && reason === 'internal_error') {
        throw error;
      }
      const partial = reply.trim();
      const stopped = cancelled && partial.length > 0;
      const text = cancelled
        ? stopped
          ? clip(reviewReply(partial, '').text || partial, ASSISTANT_LIMITS.replyMaxChars)
          : 'You stopped this reply before ZUILT answered. Nothing else was changed.'
        : `The assistant could not answer just now (${
            FAILURE_COPY[reason] ?? 'its answer could not be used'
          }). Your message is kept. Send it again in a moment.`;
      const messageId = await agentCall(deps.sql, deps.actor, (tx) =>
        appendMessage(
          tx,
          conversationId,
          stopped
            ? {
                role: 'assistant',
                kind: 'reply',
                generatedBy: 'ai',
                content: text,
                provider: deps.ai.name,
                model: deps.ai.model,
                usageId,
                payload: { assistant: true, stopped: true },
              }
            : {
                role: 'assistant',
                kind: 'notice',
                generatedBy: 'system',
                content: text,
                payload: cancelled ? { stopped: true } : { failure: reason },
              },
        ),
      );
      const outcome: AssistantOutcome = cancelled
        ? { status: 'cancelled', messageId }
        : { status: 'failed', messageId, reason };
      emit({ type: 'done', outcome, messageId, content: text, removedClaims: [] });
      return { conversation, outcome };
    }
  } finally {
    registry.end(conversationId, controller);
  }
}

/** Summarise the older part of a long thread for the next turns (after the reply). */
async function summarise(
  deps: AssistantDeps,
  conversationId: string,
  job: { rows: HistoryRow[]; summary: string | null },
) {
  try {
    const result = await deps.ai.generate({
      messages: [
        { role: 'system', content: SUMMARY_PROMPT },
        {
          role: 'user',
          content: `${job.summary ? `EARLIER SUMMARY\n${job.summary}\n\n` : ''}CONVERSATION\n${transcript(job.rows)}`,
        },
      ],
      temperature: 0,
      maxOutputTokens: 600,
      thinking: 'low',
      signal: AbortSignal.timeout(60_000),
    });
    const text = clip(result.text.trim(), 4000);
    if (!text) return;
    const through = job.rows.at(-1)!.seq;
    await agentCall(
      deps.sql,
      deps.actor,
      (tx) => tx`select private.set_agent_conversation_summary(${conversationId},
        ${text}, ${through})`,
    );
  } catch (error) {
    if (!isAiCancelled(error)) {
      deps.logger?.warn('thread summary failed; the next turn uses recent messages', {
        err: error,
      });
    }
  }
}

async function loadHistory(tx: Tx, conversationId: string) {
  const [conv] = await tx<{ summary: string | null; summary_through_seq: string | null }[]>`
    select summary, summary_through_seq from public.agent_conversations
    where id = ${conversationId}`;
  const rows = await tx<
    { seq: string; role: HistoryRow['role']; kind: HistoryRow['kind']; content: string }[]
  >`
    select * from (
      select seq, role, kind, content from public.agent_messages
      where conversation_id = ${conversationId} order by seq desc limit 80
    ) m order by m.seq`;
  return {
    rows: rows.map((r) => ({ seq: Number(r.seq), role: r.role, kind: r.kind, content: r.content })),
    summary: conv?.summary ?? null,
    through: conv?.summary_through_seq == null ? null : Number(conv.summary_through_seq),
  };
}
