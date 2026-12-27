import { AppError, type ErrorCode } from '@zuilt/errors';
import { fromCampaignDbError } from '@zuilt/campaigns';

/**
 * Error reasons for M8 (20261229000000_opportunity_discovery.sql). Shared reasons
 * (campaign_not_found, campaign_archived, workspace_not_found, forbidden …) fall
 * through to the campaign, identity and workspace mappings.
 */

export const DISCOVERY_RATE_LIMITS = {
  perMemberPerDay: 10,
  perWorkspacePerDay: 30,
} as const;

export type OpportunityErrorReason =
  | 'opportunity_not_found'
  | 'invalid_opportunity'
  | 'discovery_in_progress'
  | 'campaign_not_active'
  | 'discovery_rate_limited'
  | 'workspace_discovery_rate_limited'
  | 'lease_lost'
  | 'access_revoked'
  | 'invalid_job';

const REASONS: Record<OpportunityErrorReason, { code: ErrorCode; message: string }> = {
  opportunity_not_found: { code: 'NOT_FOUND', message: 'Opportunity not found.' },
  invalid_opportunity: {
    code: 'VALIDATION_ERROR',
    message: 'Check the opportunity and try again.',
  },
  discovery_in_progress: {
    code: 'CONFLICT',
    message: 'A search for this campaign is already running. Wait for it to finish.',
  },
  campaign_not_active: {
    code: 'CONFLICT',
    message: 'Resume the campaign before searching for opportunities.',
  },
  discovery_rate_limited: {
    code: 'RATE_LIMITED',
    message: `You can start up to ${DISCOVERY_RATE_LIMITS.perMemberPerDay} opportunity searches a day in this workspace. Try again later.`,
  },
  workspace_discovery_rate_limited: {
    code: 'RATE_LIMITED',
    message:
      'This workspace has reached its daily limit of opportunity searches. Try again tomorrow.',
  },
  lease_lost: { code: 'CONFLICT', message: 'The background job no longer holds its lease.' },
  access_revoked: {
    code: 'FORBIDDEN',
    message: 'The member who asked no longer has access to this workspace.',
  },
  invalid_job: { code: 'VALIDATION_ERROR', message: 'Invalid background job.' },
};

export function opportunityError(
  reason: OpportunityErrorReason,
  options: { cause?: unknown } = {},
) {
  const { code, message } = REASONS[reason];
  return new AppError(code, message, { details: { reason }, cause: options.cause, expose: true });
}

export function fromOpportunityDbError(error: unknown): AppError | null {
  if (typeof error !== 'object' || error === null) return null;
  const { code, message } = error as { code?: unknown; message?: unknown };
  if (typeof code !== 'string' || !code.startsWith('ZA')) return null;
  if (typeof message === 'string' && message in REASONS) {
    return opportunityError(message as OpportunityErrorReason, { cause: error });
  }
  return fromCampaignDbError(error);
}

export async function mapOpportunityDbErrors<T>(promise: Promise<T>): Promise<T> {
  try {
    return await promise;
  } catch (error) {
    throw fromOpportunityDbError(error) ?? error;
  }
}
