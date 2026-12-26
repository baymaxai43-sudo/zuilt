import { AppError, type ErrorCode } from '@zuilt/errors';
import { fromCampaignDbError } from '@zuilt/campaigns';
import { AGENT_RATE_LIMITS } from './model';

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
  | 'workspace_rate_limited';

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
  return fromCampaignDbError(error);
}

export async function mapAgentDbErrors<T>(promise: Promise<T>): Promise<T> {
  try {
    return await promise;
  } catch (error) {
    throw fromAgentDbError(error) ?? error;
  }
}
