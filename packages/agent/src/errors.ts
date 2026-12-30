import { AppError, type ErrorCode } from '@zuilt/errors';
import { fromApplicationDbError } from '@zuilt/applications';
import { AGENT_ACTION_LIMITS, AGENT_RATE_LIMITS } from './model';

/**
 * Error reasons for M6 (SQL functions in 20261227000000_central_agent.sql use the same
 * ZA-class contract as M2–M5). Shared reasons (workspace_not_found, campaign_not_found,
 * campaign_archived, limit_reached, cv_not_found …) fall through to the campaign,
 * identity and workspace mappings.
 */

export type AgentErrorReason =
  | 'conversation_not_found'
  | 'clarification_not_found'
  | 'clarification_closed'
  | 'agent_busy'
  | 'invalid_conversation'
  | 'invalid_message'
  | 'invalid_clarification'
  | 'invalid_answer'
  | 'invalid_proposal'
  | 'invalid_execution'
  | 'rate_limited'
  | 'workspace_rate_limited'
  | 'memory_not_found'
  | 'action_not_found'
  | 'action_closed'
  | 'action_expired'
  | 'invalid_memory'
  | 'invalid_action'
  | 'invalid_summary'
  | 'action_rate_limited'
  | 'conversation_has_campaign'
  | 'campaign_already_linked';

const REASONS: Record<AgentErrorReason, { code: ErrorCode; message: string }> = {
  conversation_not_found: { code: 'NOT_FOUND', message: 'Conversation not found.' },
  clarification_not_found: { code: 'NOT_FOUND', message: 'That question was not found.' },
  clarification_closed: { code: 'CONFLICT', message: 'That question has already been handled.' },
  agent_busy: {
    code: 'CONFLICT',
    message: 'The assistant is still answering your previous message. Wait for it to finish.',
  },
  invalid_conversation: { code: 'VALIDATION_ERROR', message: 'Check the conversation details.' },
  invalid_message: { code: 'VALIDATION_ERROR', message: 'That message could not be saved.' },
  invalid_clarification: { code: 'VALIDATION_ERROR', message: 'That question could not be saved.' },
  invalid_answer: { code: 'VALIDATION_ERROR', message: 'Check your answer and try again.' },
  invalid_proposal: { code: 'VALIDATION_ERROR', message: 'That suggestion could not be saved.' },
  invalid_execution: {
    code: 'VALIDATION_ERROR',
    message: 'The assistant work plan could not be saved.',
  },
  rate_limited: {
    code: 'RATE_LIMITED',
    message: `You are sending messages faster than the assistant allows (${AGENT_RATE_LIMITS.perUserPerMinute} a minute, ${AGENT_RATE_LIMITS.perUserPerDay} a day). Try again shortly.`,
  },
  memory_not_found: { code: 'NOT_FOUND', message: 'That memory was not found.' },
  action_not_found: { code: 'NOT_FOUND', message: 'That action was not found.' },
  action_closed: { code: 'CONFLICT', message: 'That action has already been handled.' },
  action_expired: {
    code: 'CONFLICT',
    message: 'That suggestion expired. Ask the assistant again if you still want it.',
  },
  invalid_memory: { code: 'VALIDATION_ERROR', message: 'That memory could not be saved.' },
  invalid_action: {
    code: 'VALIDATION_ERROR',
    message: 'The assistant suggested something it is not allowed to do here.',
  },
  invalid_summary: { code: 'VALIDATION_ERROR', message: 'The summary could not be saved.' },
  action_rate_limited: {
    code: 'RATE_LIMITED',
    message: `The assistant has proposed too many changes recently (${AGENT_ACTION_LIMITS.perUserPerHour} an hour). Try again later.`,
  },
  conversation_has_campaign: {
    code: 'CONFLICT',
    message: 'This chat already has its search. Start a new chat for a different search.',
  },
  campaign_already_linked: {
    code: 'CONFLICT',
    message: 'That campaign already belongs to another chat.',
  },
  workspace_rate_limited: {
    code: 'RATE_LIMITED',
    message: 'This workspace has reached its daily limit of assistant replies. Try again tomorrow.',
  },
};

export function agentError(reason: AgentErrorReason, options: { cause?: unknown } = {}) {
  const { code, message } = REASONS[reason];
  return new AppError(code, message, { details: { reason }, cause: options.cause, expose: true });
}

export function fromAgentDbError(error: unknown): AppError | null {
  if (typeof error !== 'object' || error === null) return null;
  const { code, message } = error as { code?: unknown; message?: unknown };
  if (typeof code !== 'string' || !code.startsWith('ZA')) return null;
  if (typeof message === 'string' && message in REASONS) {
    return agentError(message as AgentErrorReason, { cause: error });
  }
  // Applications fall back to opportunities, campaigns, identity and workspaces.
  return fromApplicationDbError(error);
}

export async function mapAgentDbErrors<T>(promise: Promise<T>): Promise<T> {
  try {
    return await promise;
  } catch (error) {
    throw fromAgentDbError(error) ?? error;
  }
}
