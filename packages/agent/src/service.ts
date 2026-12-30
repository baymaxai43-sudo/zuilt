import { withUserContext, type Sql, type Tx, type UserActor } from '@zuilt/db';
import { requireMembership } from '@zuilt/workspaces';
import { assessContext, type Assessment, type ClarificationOption } from './assessment';
import { retrieveAgentContext, type AgentContext } from './context';
import { agentError, mapAgentDbErrors } from './errors';
import {
  SAVE_TARGET_COPY,
  type ClarificationStatus,
  type MessageAuthor,
  type MessageKind,
  type MessageRole,
  type SaveTarget,
} from './model';
import type { CreateConversationInput } from './schemas';
import type { StepStatus } from './specialists';

/**
 * Conversation services: reads under RLS (a conversation is visible only to the member
 * who started it), writes through the private.* functions, all inside withUserContext.
 */

const iso = (v: Date | string | null | undefined): string | null =>
  v === null || v === undefined ? null : new Date(v).toISOString();

export const agentCall = <T>(sql: Sql, actor: UserActor, fn: (tx: Tx) => Promise<T>) =>
  mapAgentDbErrors(withUserContext(sql, actor, fn));

// ---------------------------------------------------------------------------
// Views
// ---------------------------------------------------------------------------

export interface ConversationView {
  id: string;
  workspaceId: string;
  title: string | null;
  campaign: { id: string; name: string; status: string } | null;
  messageCount: number;
  lastMessageAt: string | null;
  createdAt: string;
}

export interface MessageView {
  id: string;
  role: MessageRole;
  kind: MessageKind;
  content: string;
  generatedBy: MessageAuthor;
  payload: Record<string, unknown>;
  createdAt: string;
}

export interface ClarificationView {
  id: string;
  key: string;
  label: string;
  question: string;
  reason: string | null;
  answerType: 'text' | 'choice';
  options: ClarificationOption[];
  saveTarget: SaveTarget;
  /** Plain-language destination, e.g. "campaign context". */
  savesTo: string;
  blocking: boolean;
  generatedBy: 'rules' | 'ai';
  status: ClarificationStatus;
  answer: string | null;
  askedInMessageId: string | null;
  answeredAt: string | null;
  createdAt: string;
}

/** An unverified suggestion the AI took from the user's words, and where it stands now. */
export interface SuggestionView {
  id: string;
  target: 'campaign_context' | 'profile_fact';
  text: string;
  evidence: string | null;
  confidence: number | null;
  status: 'unverified' | 'confirmed' | 'rejected' | 'removed';
  messageId: string;
}

export interface ConversationDetail {
  conversation: ConversationView;
  messages: MessageView[];
  clarifications: ClarificationView[];
  suggestions: SuggestionView[];
  /** This conversation's orchestration runs (live status), newest first. */
  executions: AgentExecutionView[];
}

interface ConversationRow {
  id: string;
  workspace_id: string;
  campaign_id: string | null;
  title: string | null;
  message_count: number;
  last_message_at: Date | null;
  created_at: Date;
  campaign_name: string | null;
  campaign_status: string | null;
}

const toConversation = (r: ConversationRow): ConversationView => ({
  id: r.id,
  workspaceId: r.workspace_id,
  title: r.title,
  campaign:
    r.campaign_id === null
      ? null
      : { id: r.campaign_id, name: r.campaign_name ?? '', status: r.campaign_status ?? '' },
  messageCount: r.message_count,
  lastMessageAt: iso(r.last_message_at),
  createdAt: iso(r.created_at)!,
});

interface MessageRow {
  id: string;
  role: MessageRole;
  kind: MessageKind;
  content: string;
  generated_by: MessageAuthor;
  payload: Record<string, unknown>;
  created_at: Date;
}

const toMessage = (r: MessageRow): MessageView => ({
  id: r.id,
  role: r.role,
  kind: r.kind,
  content: r.content,
  generatedBy: r.generated_by,
  payload: r.payload,
  createdAt: iso(r.created_at)!,
});

interface ClarificationRow {
  id: string;
  key: string;
  label: string;
  question: string;
  reason: string | null;
  answer_type: 'text' | 'choice';
  options: ClarificationOption[];
  save_target: SaveTarget;
  blocking: boolean;
  generated_by: 'rules' | 'ai';
  status: ClarificationStatus;
  answer: string | null;
  asked_in_message_id: string | null;
  answered_at: Date | null;
  created_at: Date;
}

const toClarification = (r: ClarificationRow): ClarificationView => ({
  id: r.id,
  key: r.key,
  label: r.label,
  question: r.question,
  reason: r.reason,
  answerType: r.answer_type,
  options: r.options,
  saveTarget: r.save_target,
  savesTo: SAVE_TARGET_COPY[r.save_target],
  blocking: r.blocking,
  generatedBy: r.generated_by,
  status: r.status,
  answer: r.answer,
  askedInMessageId: r.asked_in_message_id,
  answeredAt: iso(r.answered_at),
  createdAt: iso(r.created_at)!,
});

async function loadConversations(
  tx: Tx,
  workspaceId: string,
  opts: { conversationId?: string; campaignId?: string; limit?: number } = {},
): Promise<ConversationView[]> {
  const rows = await tx<ConversationRow[]>`
    select c.id, c.workspace_id, c.campaign_id, c.title, c.message_count, c.last_message_at,
           c.created_at, k.name as campaign_name, k.status as campaign_status
    from public.agent_conversations c
    left join public.campaigns k on k.id = c.campaign_id
    where c.workspace_id = ${workspaceId}
      ${opts.conversationId ? tx`and c.id = ${opts.conversationId}` : tx``}
      ${opts.campaignId ? tx`and c.campaign_id = ${opts.campaignId}` : tx``}
    order by coalesce(c.last_message_at, c.created_at) desc
    limit ${opts.limit ?? 200}`;
  return rows.map(toConversation);
}

// ---------------------------------------------------------------------------
// Conversations
// ---------------------------------------------------------------------------

export async function listConversations(
  sql: Sql,
  actor: UserActor,
  workspaceId: string,
  opts: { campaignId?: string; limit?: number } = {},
): Promise<ConversationView[]> {
  await requireMembership(sql, actor, workspaceId);
  return agentCall(sql, actor, (tx) => loadConversations(tx, workspaceId, opts));
}

export async function getConversation(
  sql: Sql,
  actor: UserActor,
  workspaceId: string,
  conversationId: string,
): Promise<ConversationView> {
  await requireMembership(sql, actor, workspaceId);
  const [conversation] = await agentCall(sql, actor, (tx) =>
    loadConversations(tx, workspaceId, { conversationId }),
  );
  if (!conversation) throw agentError('conversation_not_found');
  return conversation;
}

export async function createConversation(
  sql: Sql,
  actor: UserActor,
  workspaceId: string,
  input: CreateConversationInput,
): Promise<ConversationView> {
  await requireMembership(sql, actor, workspaceId);
  const id = await agentCall(sql, actor, async (tx) => {
    const [row] = await tx<{ id: string }[]>`
      select private.create_agent_conversation(${workspaceId}, ${input.campaignId ?? null},
                                               ${input.title ?? null}) as id`;
    return row!.id;
  });
  return getConversation(sql, actor, workspaceId, id);
}

export async function renameConversation(
  sql: Sql,
  actor: UserActor,
  workspaceId: string,
  conversationId: string,
  title: string,
): Promise<ConversationView> {
  await getConversation(sql, actor, workspaceId, conversationId);
  await agentCall(
    sql,
    actor,
    (tx) => tx`select private.rename_agent_conversation(${conversationId}, ${title})`,
  );
  return getConversation(sql, actor, workspaceId, conversationId);
}

export async function deleteConversation(
  sql: Sql,
  actor: UserActor,
  workspaceId: string,
  conversationId: string,
): Promise<void> {
  const conversation = await getConversation(sql, actor, workspaceId, conversationId);
  // Campaign = chat: deleting the chat pauses its campaign, so nothing keeps running unseen.
  // The campaign and its history are kept (and audited).
  if (conversation.campaign?.status === 'active') {
    await agentCall(
      sql,
      actor,
      (tx) => tx`select private.set_campaign_status(${conversation.campaign!.id}, 'pause')`,
    ).catch(() => undefined);
  }
  await agentCall(
    sql,
    actor,
    (tx) => tx`select private.delete_agent_conversation(${conversationId})`,
  );
}

// ---------------------------------------------------------------------------
// Messages, clarifications, suggestions
// ---------------------------------------------------------------------------

export async function loadMessages(tx: Tx, conversationId: string, limit = 200) {
  const rows = await tx<MessageRow[]>`
    select * from (
      select id, role, kind, content, generated_by, payload, created_at, seq
      from public.agent_messages where conversation_id = ${conversationId}
      order by seq desc limit ${limit}
    ) m order by m.seq`;
  return rows.map(toMessage);
}

export async function appendMessage(
  tx: Tx,
  conversationId: string,
  m: {
    role: MessageRole;
    kind: MessageKind;
    content: string;
    payload?: Record<string, unknown>;
    generatedBy: MessageAuthor;
    provider?: string | null;
    model?: string | null;
    usageId?: string | null;
  },
): Promise<string> {
  const [row] = await tx<{ id: string }[]>`
    select private.append_agent_message(${conversationId}, ${m.role}, ${m.kind}, ${m.content},
      ${tx.json((m.payload ?? {}) as never)}, ${m.generatedBy}, ${m.provider ?? null},
      ${m.model ?? null}, ${m.usageId ?? null}) as id`;
  return row!.id;
}

async function loadSuggestions(
  tx: Tx,
  conversation: ConversationView,
  messages: MessageView[],
): Promise<SuggestionView[]> {
  const owner = new Map<string, string>();
  for (const m of messages) {
    const ids = m.payload.proposalIds;
    if (Array.isArray(ids)) for (const id of ids) if (typeof id === 'string') owner.set(id, m.id);
  }
  if (owner.size === 0) return [];
  const ids = [...owner.keys()];
  if (conversation.campaign) {
    const rows = await tx<
      {
        id: string;
        body: string;
        evidence: string | null;
        confidence: string | null;
        verification_status: string;
      }[]
    >`select id, body, evidence, confidence, verification_status from public.campaign_context
      where id in ${tx(ids)} and campaign_id = ${conversation.campaign.id}`;
    const byId = new Map(rows.map((r) => [r.id, r]));
    return ids.map((id): SuggestionView => {
      const r = byId.get(id);
      return {
        id,
        target: 'campaign_context',
        text: r?.body ?? '',
        evidence: r?.evidence ?? null,
        confidence: r?.confidence == null ? null : Number(r.confidence),
        status: !r
          ? 'removed'
          : r.verification_status === 'ai_inferred_unverified'
            ? 'unverified'
            : 'confirmed',
        messageId: owner.get(id)!,
      };
    });
  }
  const rows = await tx<
    {
      id: string;
      value: { text?: string };
      evidence: string | null;
      confidence: string | null;
      verification_status: string;
      rejected_at: Date | null;
    }[]
  >`select id, value, evidence, confidence, verification_status, rejected_at
    from public.professional_facts
    where id in ${tx(ids)} and workspace_id = ${conversation.workspaceId} and scope <> 'campaign'`;
  const byId = new Map(rows.map((r) => [r.id, r]));
  return ids.map((id): SuggestionView => {
    const r = byId.get(id);
    return {
      id,
      target: 'profile_fact',
      text: r?.value.text ?? '',
      evidence: r?.evidence ?? null,
      confidence: r?.confidence == null ? null : Number(r.confidence),
      status: !r
        ? 'removed'
        : r.rejected_at
          ? 'rejected'
          : r.verification_status === 'ai_extracted_unverified'
            ? 'unverified'
            : 'confirmed',
      messageId: owner.get(id)!,
    };
  });
}

export async function getConversationDetail(
  sql: Sql,
  actor: UserActor,
  workspaceId: string,
  conversationId: string,
): Promise<ConversationDetail> {
  const conversation = await getConversation(sql, actor, workspaceId, conversationId);
  return agentCall(sql, actor, async (tx) => {
    const messages = await loadMessages(tx, conversationId);
    const clarifications = await tx<ClarificationRow[]>`
      select * from public.agent_clarifications
      where conversation_id = ${conversationId} order by created_at, id`;
    return {
      conversation,
      messages,
      clarifications: clarifications.map(toClarification),
      suggestions: await loadSuggestions(tx, conversation, messages),
      executions: await loadExecutions(tx, workspaceId, { conversationId, limit: 50 }),
    };
  });
}

/** Keys answered in this scope whose saved record still exists (spec §6.1 step 7). */
export async function answeredKeys(
  tx: Tx,
  workspaceId: string,
  campaignId: string | null,
): Promise<Set<string>> {
  const rows = await tx<{ key: string }[]>`
    select distinct key from public.agent_clarifications
    where workspace_id = ${workspaceId} and campaign_id is not distinct from ${campaignId}
      and status = 'answered'
      and (saved_context_id is not null or saved_fact_id is not null or saved_cv_id is not null)`;
  return new Set(rows.map((r) => r.key));
}

/** What the assistant can see for this conversation, and what is missing (rules only). */
export async function assessConversation(
  sql: Sql,
  actor: UserActor,
  conversation: ConversationView,
): Promise<{ context: AgentContext; assessment: Assessment }> {
  const campaignId = conversation.campaign?.id ?? null;
  const context = await retrieveAgentContext(sql, actor, conversation.workspaceId, campaignId);
  const keys = await agentCall(sql, actor, (tx) =>
    answeredKeys(tx, conversation.workspaceId, campaignId),
  );
  return { context, assessment: assessContext(context, { answeredKeys: keys }) };
}

export async function answerClarification(
  sql: Sql,
  actor: UserActor,
  workspaceId: string,
  conversationId: string,
  clarificationId: string,
  answer: string,
): Promise<{ target: SaveTarget; recordId: string }> {
  await getConversation(sql, actor, workspaceId, conversationId);
  return agentCall(sql, actor, async (tx) => {
    const [q] = await tx<
      {
        label: string;
        save_target: SaveTarget;
        answer_type: string;
        options: ClarificationOption[];
      }[]
    >`
      select label, save_target, answer_type, options from public.agent_clarifications
      where id = ${clarificationId} and conversation_id = ${conversationId}`;
    if (!q) throw agentError('clarification_not_found');
    const [row] = await tx<{ result: { target: SaveTarget; recordId: string } }[]>`
      select private.answer_agent_clarification(${clarificationId}, ${answer}) as result`;
    const shown =
      q.answer_type === 'choice'
        ? (q.options.find((o) => o.value === answer.trim())?.label ?? answer)
        : answer.trim();
    await appendMessage(tx, conversationId, {
      role: 'assistant',
      kind: 'notice',
      generatedBy: 'system',
      content: `Saved to ${SAVE_TARGET_COPY[q.save_target]} — ${q.label}: ${shown}`,
      payload: { clarificationId, savedTo: q.save_target, recordId: row!.result.recordId },
    });
    return row!.result;
  });
}

export async function dismissClarification(
  sql: Sql,
  actor: UserActor,
  workspaceId: string,
  conversationId: string,
  clarificationId: string,
): Promise<void> {
  await getConversation(sql, actor, workspaceId, conversationId);
  await agentCall(sql, actor, async (tx) => {
    const [q] = await tx<{ id: string }[]>`
      select id from public.agent_clarifications
      where id = ${clarificationId} and conversation_id = ${conversationId}`;
    if (!q) throw agentError('clarification_not_found');
    await tx`select private.dismiss_agent_clarification(${clarificationId})`;
  });
}

// ---------------------------------------------------------------------------
// Orchestration activity (M7)
// ---------------------------------------------------------------------------

export type ExecutionStatus =
  'queued' | 'running' | 'completed' | 'partially_completed' | 'failed' | 'cancelled';

export interface AgentExecutionStepView {
  id: string;
  specialist: string;
  status: StepStatus;
  summary: string;
  /** Structured result for completed steps; never internal reasoning. */
  output: Record<string, unknown>;
  errorReason: string | null;
  attempts: number;
  startedAt: string | null;
  finishedAt: string | null;
}

export interface AgentExecutionView {
  id: string;
  objective: string;
  status: ExecutionStatus;
  conversationId: string;
  campaign: { id: string; name: string } | null;
  createdAt: string;
  startedAt: string | null;
  completedAt: string | null;
  steps: AgentExecutionStepView[];
}

export const EXECUTION_OPEN_STATUSES: readonly ExecutionStatus[] = ['queued', 'running'];

interface ExecutionRow {
  id: string;
  objective: string;
  status: ExecutionStatus;
  conversation_id: string;
  campaign_id: string | null;
  campaign_name: string | null;
  created_at: Date;
  started_at: Date | null;
  completed_at: Date | null;
  steps: {
    id: string;
    specialist: string;
    status: StepStatus;
    summary: string;
    output: Record<string, unknown>;
    error_reason: string | null;
    attempts: number;
    started_at: string | null;
    finished_at: string | null;
  }[];
}

async function loadExecutions(
  tx: Tx,
  workspaceId: string,
  opts: { conversationId?: string; limit: number },
): Promise<AgentExecutionView[]> {
  // RLS limits rows to the requesting member's own executions.
  const rows = await tx<ExecutionRow[]>`
    select e.id, e.objective, e.status, e.conversation_id, e.campaign_id, k.name as campaign_name,
           e.created_at, e.started_at, e.completed_at,
           coalesce((
             select jsonb_agg(jsonb_build_object(
               'id', s.id, 'specialist', s.specialist, 'status', s.status, 'summary', s.summary,
               'output', s.output, 'error_reason', s.error_reason, 'attempts', s.attempts,
               'started_at', s.started_at, 'finished_at', s.finished_at) order by s.position)
             from public.agent_execution_steps s where s.execution_id = e.id
           ), '[]'::jsonb) as steps
    from public.agent_executions e
    left join public.campaigns k on k.id = e.campaign_id
    where e.workspace_id = ${workspaceId}
      ${opts.conversationId ? tx`and e.conversation_id = ${opts.conversationId}` : tx``}
    order by e.created_at desc, e.id
    limit ${opts.limit}`;
  return rows.map((r) => ({
    id: r.id,
    objective: r.objective,
    status: r.status,
    conversationId: r.conversation_id,
    campaign: r.campaign_id ? { id: r.campaign_id, name: r.campaign_name ?? '' } : null,
    createdAt: iso(r.created_at)!,
    startedAt: iso(r.started_at),
    completedAt: iso(r.completed_at),
    steps: r.steps.map((s) => ({
      id: s.id,
      specialist: s.specialist,
      status: s.status,
      summary: s.summary,
      output: s.output,
      errorReason: s.error_reason,
      attempts: s.attempts,
      startedAt: iso(s.started_at),
      finishedAt: iso(s.finished_at),
    })),
  }));
}

/** The member's own orchestration activity in this workspace, newest first (RLS). */
export async function listAgentExecutions(
  sql: Sql,
  actor: UserActor,
  workspaceId: string,
  opts: { limit?: number } = {},
): Promise<AgentExecutionView[]> {
  await requireMembership(sql, actor, workspaceId);
  const limit = Math.max(1, Math.min(opts.limit ?? 50, 100));
  return agentCall(sql, actor, (tx) => loadExecutions(tx, workspaceId, { limit }));
}
