import { z } from 'zod';
import type { AiToolDeclaration, AiResponseSchema } from '@zuilt/ai';
import {
  campaignRequiresApproval,
  getCampaignContext,
  type CampaignView,
  type ExternalActionType,
} from '@zuilt/campaigns';
import type { Sql, UserActor } from '@zuilt/db';
import { renderContextForPrompt, type AgentContext } from './context';

/**
 * Tool registry for the central agent (spec §10, §17 "Tool calling").
 *
 * Each tool declares its permission. `read` tools only read what the signed-in user
 * may see (RLS) and respect the conversation's context boundary. `external_action`
 * tools represent the user outside ZUILT (sending, submitting): every call goes
 * through `authorizeToolCall`, which applies the campaign's automation permission
 * (`campaignRequiresApproval`, M5). M6 registers no external tools and keeps
 * `EXTERNAL_ACTIONS_ENABLED` off, so nothing external can run; M7 specialists and the
 * M9/M10 approval flow plug in here.
 */

export type ToolPermission = 'read' | 'external_action';

export interface ToolContext {
  sql: Sql;
  actor: UserActor;
  workspaceId: string;
  campaignId: string | null;
  context: AgentContext;
}

export interface AgentTool<I = unknown> {
  name: string;
  description: string;
  parameters?: AiResponseSchema;
  permission: ToolPermission;
  /** Conversation scopes the tool is offered in (context boundary). */
  scopes: ReadonlyArray<'workspace' | 'campaign'>;
  /** For external actions: what it does, for the approval check. */
  actionType?: ExternalActionType;
  input: z.ZodType<I>;
  run(args: I, ctx: ToolContext): Promise<unknown>;
}

/** Off in M6. External actions arrive with approvals (M9) and integrations (M10). */
export const EXTERNAL_ACTIONS_ENABLED = false;

export type ToolDecision =
  | { decision: 'execute' }
  | { decision: 'needs_approval'; reason: string }
  | { decision: 'refuse'; reason: string };

export function authorizeToolCall(
  tool: Pick<AgentTool, 'permission' | 'actionType' | 'scopes'>,
  scope: 'workspace' | 'campaign',
  campaign: Pick<CampaignView, 'status' | 'automation'> | null,
  destination?: string,
): ToolDecision {
  if (!tool.scopes.includes(scope)) return { decision: 'refuse', reason: 'outside_context' };
  if (tool.permission === 'read') return { decision: 'execute' };
  if (!campaign || !tool.actionType) return { decision: 'refuse', reason: 'no_campaign' };
  if (
    campaignRequiresApproval(campaign, {
      type: tool.actionType,
      destination: destination ?? null,
    })
  ) {
    return { decision: 'needs_approval', reason: 'approval_required' };
  }
  if (!EXTERNAL_ACTIONS_ENABLED) return { decision: 'refuse', reason: 'external_actions_disabled' };
  return { decision: 'execute' };
}

export function toDeclaration(tool: AgentTool): AiToolDeclaration {
  return {
    name: tool.name,
    description: tool.description,
    ...(tool.parameters ? { parameters: tool.parameters } : {}),
  };
}

const getCampaignDetails: AgentTool<{ campaignId: string }> = {
  name: 'get_campaign_details',
  description:
    'Read one campaign of this workspace in full: target, preferences, CVs, campaign context and the profile facts it may use.',
  parameters: {
    type: 'OBJECT',
    properties: { campaignId: { type: 'STRING', description: 'Campaign id from CONTEXT' } },
    required: ['campaignId'],
  },
  permission: 'read',
  scopes: ['workspace'],
  input: z.object({ campaignId: z.uuid() }),
  async run({ campaignId }, ctx) {
    const campaign = await getCampaignContext(ctx.sql, ctx.actor, ctx.workspaceId, campaignId);
    return {
      details: renderContextForPrompt(
        { scope: 'campaign', workspaceId: ctx.workspaceId, campaign, cvs: ctx.context.cvs },
        6000,
      ),
    };
  },
};

/** The tools the central agent has in M6 (read-only). */
export const DEFAULT_AGENT_TOOLS: AgentTool[] = [getCampaignDetails as AgentTool];

export function toolsForScope(tools: AgentTool[], scope: 'workspace' | 'campaign'): AgentTool[] {
  return tools.filter((t) => t.scopes.includes(scope));
}
