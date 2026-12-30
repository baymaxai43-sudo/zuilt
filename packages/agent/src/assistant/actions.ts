import type { AiProvider } from '@zuilt/ai';
import type { Sql, Tx, UserActor } from '@zuilt/db';
import type { Logger } from '@zuilt/logger';
import { AppError } from '@zuilt/errors';
import { requireMembership } from '@zuilt/workspaces';
import { agentError } from '../errors';
import { agentCall, appendMessage } from '../service';
import {
  findAssistantTool,
  toolFailureReason,
  ToolRefusal,
  type ActionTool,
  type AssistantToolContext,
} from './tools';

/**
 * Confirmable assistant actions. Flow:
 *
 *   model calls an action tool → plan() validates and resolves it (scope, live data)
 *   → private.propose_agent_action records it and decides, in the database, whether the
 *     campaign's Autopilot authorises it
 *       - Ask first (default): status `proposed`; the chat shows a confirm card
 *       - Autopilot: status `confirmed` (authorization `autopilot`); it runs at once
 *   → the member confirms (private.confirm_agent_action: once, by its owner, within 24 h)
 *   → execute() runs the stored, re-validated arguments as the member, through the same
 *     services (and their RLS, role checks and rate limits) the app uses
 *   → private.finish_agent_action records the outcome. Every step is audited.
 */

export type ActionStatus =
  'proposed' | 'confirmed' | 'succeeded' | 'failed' | 'cancelled' | 'expired';

export interface ActionView {
  id: string;
  conversationId: string;
  tool: string;
  label: string;
  summary: string;
  details: string[];
  status: ActionStatus;
  authorization: 'user_confirmed' | 'autopilot' | null;
  automationMode: 'approval_required' | 'limited' | 'full' | null;
  campaignId: string | null;
  applicationId: string | null;
  /** What happened, once it ran. */
  outcome: string | null;
  link: string | null;
  errorReason: string | null;
  createdAt: string;
  expiresAt: string;
}

interface ActionRow {
  id: string;
  conversation_id: string;
  workspace_id: string;
  tool: string;
  args: Record<string, unknown>;
  summary: string;
  status: ActionStatus;
  authorization_kind: 'user_confirmed' | 'autopilot' | null;
  automation_mode: 'approval_required' | 'limited' | 'full' | null;
  campaign_id: string | null;
  application_id: string | null;
  result: Record<string, unknown> | null;
  error_reason: string | null;
  created_at: Date;
}

const EXPIRY_MS = 24 * 60 * 60 * 1000;

/** Plain words for why an action failed: the service's own exposed message when it has one. */
export function failureMessage(error: unknown): string {
  if (error instanceof ToolRefusal) return error.message;
  if (error instanceof AppError && error.expose && error.code !== 'INTERNAL_ERROR') {
    return error.message;
  }
  return 'something went wrong on our side. Nothing was changed.';
}

export function toActionView(r: ActionRow): ActionView {
  const tool = findAssistantTool(r.tool);
  let details: string[] = [];
  if (tool?.kind === 'action') {
    const parsed = tool.input.safeParse(r.args);
    if (parsed.success) details = tool.describe(parsed.data);
  }
  const result = r.result ?? {};
  return {
    id: r.id,
    conversationId: r.conversation_id,
    tool: r.tool,
    label: tool?.label ?? r.tool,
    summary: r.summary,
    details,
    status:
      r.status === 'proposed' && Date.now() - new Date(r.created_at).getTime() > EXPIRY_MS
        ? 'expired'
        : r.status,
    authorization: r.authorization_kind,
    automationMode: r.automation_mode,
    campaignId: r.campaign_id,
    applicationId: r.application_id,
    outcome: typeof result.message === 'string' ? result.message : null,
    link: typeof result.link === 'string' ? result.link : null,
    errorReason: r.error_reason,
    createdAt: new Date(r.created_at).toISOString(),
    expiresAt: new Date(new Date(r.created_at).getTime() + EXPIRY_MS).toISOString(),
  };
}

async function loadAction(tx: Tx, workspaceId: string, actionId: string): Promise<ActionRow> {
  const [row] = await tx<ActionRow[]>`
    select * from public.agent_actions
    where id = ${actionId} and workspace_id = ${workspaceId} and user_id = auth.uid()`;
  if (!row) throw agentError('action_not_found');
  return row;
}

export async function loadConversationActions(tx: Tx, conversationId: string) {
  const rows = await tx<ActionRow[]>`
    select * from public.agent_actions where conversation_id = ${conversationId}
    order by created_at, id limit 200`;
  return rows.map(toActionView);
}

export interface ProposedAction {
  /** Null when the arguments were invalid (nothing was recorded). */
  view: ActionView | null;
  /** What the model is told. */
  toolResult: Record<string, unknown>;
}

/**
 * Record what the model asked for. Ask first → a proposal waiting for the member.
 * Autopilot → executed now (and audited). Refusals are returned to the model, not thrown.
 */
export async function proposeAction(
  ctx: AssistantToolContext & { logger?: Logger },
  tool: ActionTool,
  rawArgs: Record<string, unknown>,
): Promise<ProposedAction> {
  const parsed = tool.input.safeParse(rawArgs);
  if (!parsed.success) {
    return {
      view: null,
      toolResult: {
        error: 'invalid_arguments',
        issues: parsed.error.issues.slice(0, 5).map((i) => `${i.path.join('.')}: ${i.message}`),
      },
    };
  }
  const args = parsed.data;
  const plan = await tool.plan(args, ctx);
  const { id, autopilot, chatCampaign } = await agentCall(ctx.sql, ctx.actor, async (tx) => {
    const [row] = await tx<{ r: { id: string; autopilot: boolean; chatCampaign?: boolean } }[]>`
      select private.propose_agent_action(${ctx.conversationId}, ${tool.name},
        ${tx.json(args as never)}, ${plan.summary}, ${plan.campaignId},
        ${plan.applicationId}) as r`;
    return row!.r;
  });
  if (!autopilot) {
    const view = await getAction(ctx.sql, ctx.actor, ctx.workspaceId, id);
    return {
      view,
      toolResult: {
        status: 'awaiting_confirmation',
        actionId: id,
        summary: plan.summary,
        note: 'Shown to the member as a confirm card. It has NOT happened. Tell them what it will do and that it runs when they confirm.',
      },
    };
  }
  const view = await executeConfirmed(ctx, id);
  return {
    view,
    toolResult:
      view.status === 'succeeded'
        ? {
            status: chatCampaign ? 'done' : 'done_on_autopilot',
            actionId: id,
            outcome: view.outcome,
            note: chatCampaign
              ? 'Done (this chat’s own search settings change without a confirm card). Tell the member in a line what was set up or changed and what happens next.'
              : 'The campaign is on Autopilot, so this ran without asking and was recorded. Tell the member what was done.',
          }
        : {
            status: 'failed',
            actionId: id,
            reason: view.errorReason,
            note: 'It did not happen. Tell the member plainly.',
          },
  };
}

/** Run a confirmed action exactly once and record the outcome. */
async function executeConfirmed(
  ctx: AssistantToolContext & { logger?: Logger },
  actionId: string,
): Promise<ActionView> {
  const row = await agentCall(ctx.sql, ctx.actor, (tx) =>
    loadAction(tx, ctx.workspaceId, actionId),
  );
  const tool = findAssistantTool(row.tool);
  let status: 'succeeded' | 'failed' = 'failed';
  let result: Record<string, unknown> = {};
  let reason: string | null = null;
  try {
    if (!tool || tool.kind !== 'action') throw new ToolRefusal('unknown_tool', 'Unknown action.');
    const args = tool.input.parse(row.args);
    const outcome = await tool.execute(args, ctx);
    status = 'succeeded';
    result = {
      ...outcome.result,
      message: outcome.message,
      ...(outcome.link ? { link: outcome.link } : {}),
    };
  } catch (error) {
    reason = toolFailureReason(error);
    result = { message: `It didn’t go through: ${failureMessage(error)}` };
    ctx.logger?.warn('assistant action failed', { actionId, tool: row.tool, reason, err: error });
  }
  await agentCall(
    ctx.sql,
    ctx.actor,
    (tx) => tx`select private.finish_agent_action(${actionId}, ${status},
      ${tx.json(result as never)}, ${reason})`,
  );
  return getAction(ctx.sql, ctx.actor, ctx.workspaceId, actionId);
}

export async function getAction(
  sql: Sql,
  actor: UserActor,
  workspaceId: string,
  actionId: string,
): Promise<ActionView> {
  return agentCall(sql, actor, async (tx) =>
    toActionView(await loadAction(tx, workspaceId, actionId)),
  );
}

async function conversationScope(sql: Sql, actor: UserActor, row: ActionRow) {
  return agentCall(sql, actor, async (tx) => {
    const [conv] = await tx<{ campaign_id: string | null }[]>`
      select campaign_id from public.agent_conversations where id = ${row.conversation_id}`;
    if (!conv) throw agentError('action_not_found');
    const texts = await tx<{ content: string }[]>`
      select content from public.agent_messages
      where conversation_id = ${row.conversation_id} and role = 'user'
      order by seq desc limit 200`;
    return { campaignId: conv.campaign_id, userText: texts.map((t) => t.content).join('\n') };
  });
}

/** The member confirms a proposal in chat; it runs now. */
export async function confirmAction(
  deps: { sql: Sql; actor: UserActor; ai: AiProvider; logger?: Logger },
  workspaceId: string,
  actionId: string,
): Promise<ActionView> {
  await requireMembership(deps.sql, deps.actor, workspaceId);
  const row = await agentCall(deps.sql, deps.actor, (tx) => loadAction(tx, workspaceId, actionId));
  const confirmed = await agentCall(deps.sql, deps.actor, async (tx) => {
    const [r] = await tx<{ s: string }[]>`select private.confirm_agent_action(${actionId}) as s`;
    return r!.s;
  });
  if (confirmed === 'expired') throw agentError('action_expired');
  const scope = await conversationScope(deps.sql, deps.actor, row);
  const view = await executeConfirmed(
    {
      sql: deps.sql,
      actor: deps.actor,
      ai: deps.ai,
      workspaceId,
      conversationId: row.conversation_id,
      campaignId: scope.campaignId,
      userText: scope.userText,
      logger: deps.logger,
    },
    actionId,
  );
  await noteInChat(deps.sql, deps.actor, view);
  return view;
}

export async function cancelAction(
  sql: Sql,
  actor: UserActor,
  workspaceId: string,
  actionId: string,
): Promise<ActionView> {
  await requireMembership(sql, actor, workspaceId);
  await agentCall(sql, actor, async (tx) => {
    await loadAction(tx, workspaceId, actionId);
    await tx`select private.cancel_agent_action(${actionId})`;
  });
  return getAction(sql, actor, workspaceId, actionId);
}

/** A short notice in the thread so the conversation (and the model) sees what happened. */
async function noteInChat(sql: Sql, actor: UserActor, view: ActionView) {
  const content =
    view.status === 'succeeded'
      ? `Done — ${view.outcome ?? view.summary}`
      : `${view.summary}: ${view.outcome ?? 'it did not go through.'}`;
  await agentCall(sql, actor, (tx) =>
    appendMessage(tx, view.conversationId, {
      role: 'assistant',
      kind: 'notice',
      generatedBy: 'system',
      content: content.slice(0, 2000),
      payload: { actionId: view.id, actionStatus: view.status },
    }),
  ).catch(() => undefined);
}
