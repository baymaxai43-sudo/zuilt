import { AppError, type ErrorCode } from '@zuilt/errors';
import { fromIdentityDbError } from '@zuilt/identity';

/**
 * Error reasons for M5 (SQL functions in 20261226000000_campaign_management.sql use the
 * same ZA-class contract as M2–M4). Shared reasons (workspace_not_found, forbidden,
 * cv_not_found, fact_not_found, limit_reached, invalid_fact …) fall through to the
 * identity and workspace mappings.
 */

export type CampaignErrorReason =
  | 'campaign_not_found'
  | 'campaign_context_not_found'
  | 'campaign_name_taken'
  | 'campaign_archived'
  | 'campaign_active'
  | 'invalid_transition'
  | 'cv_not_ready'
  | 'fact_exists'
  | 'invalid_campaign'
  | 'invalid_campaign_cvs'
  | 'invalid_context'
  | 'invalid_automation'
  | 'automation_forbidden'
  | 'context_not_unverified';

const REASONS: Record<CampaignErrorReason, { code: ErrorCode; message: string }> = {
  campaign_not_found: { code: 'NOT_FOUND', message: 'Campaign not found.' },
  campaign_context_not_found: { code: 'NOT_FOUND', message: 'That context entry was not found.' },
  campaign_name_taken: {
    code: 'CONFLICT',
    message: 'A campaign with that name already exists in this workspace.',
  },
  campaign_archived: {
    code: 'CONFLICT',
    message: 'This campaign is archived. Restore it before changing it.',
  },
  campaign_active: {
    code: 'CONFLICT',
    message: 'Pause or archive the campaign before deleting it.',
  },
  invalid_transition: {
    code: 'CONFLICT',
    message: 'The campaign cannot move to that status from its current status.',
  },
  cv_not_ready: {
    code: 'CONFLICT',
    message: 'That CV has no uploaded version yet. Finish the upload first.',
  },
  fact_exists: { code: 'CONFLICT', message: 'Your profile already has this information.' },
  invalid_campaign: {
    code: 'VALIDATION_ERROR',
    message: 'Check the campaign details and try again.',
  },
  invalid_campaign_cvs: {
    code: 'VALIDATION_ERROR',
    message: 'Choose up to 5 CVs and mark one of them as primary.',
  },
  invalid_context: { code: 'VALIDATION_ERROR', message: 'Check the context entry and try again.' },
  automation_forbidden: {
    code: 'FORBIDDEN',
    message: 'Only workspace owners and admins can let ZUILT act without asking.',
  },
  context_not_unverified: {
    code: 'CONFLICT',
    message: 'Only unconfirmed suggestions from the assistant can be confirmed.',
  },
  invalid_automation: {
    code: 'VALIDATION_ERROR',
    message:
      'Check the automation settings: limited automation needs a daily cap and at least one allowed action.',
  },
};

export function campaignError(reason: CampaignErrorReason, options: { cause?: unknown } = {}) {
  const { code, message } = REASONS[reason];
  return new AppError(code, message, { details: { reason }, cause: options.cause, expose: true });
}

export function fromCampaignDbError(error: unknown): AppError | null {
  if (typeof error !== 'object' || error === null) return null;
  const { code, message } = error as { code?: unknown; message?: unknown };
  if (typeof code !== 'string' || !code.startsWith('ZA')) return null;
  if (typeof message === 'string' && message in REASONS) {
    return campaignError(message as CampaignErrorReason, { cause: error });
  }
  return fromIdentityDbError(error);
}

export async function mapCampaignDbErrors<T>(promise: Promise<T>): Promise<T> {
  try {
    return await promise;
  } catch (error) {
    throw fromCampaignDbError(error) ?? error;
  }
}
