import { AppError, type ErrorCode } from '@zuilt/errors';
import { fromOpportunityDbError } from '@zuilt/opportunities';
import { APPLICATION_AI_LIMITS } from './model';

/**
 * Error reasons for M9 (20261230000000_application_intelligence.sql). Shared reasons
 * (campaign_not_found, campaign_archived, cv_not_found, cv_not_ready, forbidden,
 * workspace_not_found …) fall through to the opportunity, campaign, identity and
 * workspace mappings.
 */

export type ApplicationErrorReason =
  | 'application_not_found'
  | 'approval_not_found'
  | 'application_exists'
  | 'approval_exists'
  | 'approval_closed'
  | 'application_closed'
  | 'document_missing'
  | 'invalid_stage_transition'
  | 'application_ai_busy'
  | 'invalid_application'
  | 'invalid_document'
  | 'invalid_destination'
  | 'invalid_approval'
  | 'application_ai_rate_limited'
  | 'workspace_application_ai_rate_limited'
  | 'ai_not_configured'
  | 'profile_incomplete'
  | 'ungrounded_output'
  | 'ai_invalid_output'
  | 'ai_failed'
  | 'campaign_not_active'
  | 'follow_up_not_found'
  | 'follow_up_closed'
  | 'follow_up_sending'
  | 'invalid_follow_up'
  | 'recipient_already_contacted'
  | 'company_already_contacted'
  | 'daily_email_cap_reached'
  | 'invalid_email_cap'
  | 'invalid_outreach';

const REASONS: Record<ApplicationErrorReason, { code: ErrorCode; message: string }> = {
  application_not_found: { code: 'NOT_FOUND', message: 'Application not found.' },
  approval_not_found: { code: 'NOT_FOUND', message: 'Approval not found.' },
  application_exists: {
    code: 'CONFLICT',
    message: 'An application for this opportunity already exists.',
  },
  approval_exists: {
    code: 'CONFLICT',
    message:
      'This action already has an open approval. Decide or cancel it before asking again, so nothing is sent twice.',
  },
  approval_closed: {
    code: 'CONFLICT',
    message: 'This approval has already been decided, cancelled or replaced by a newer draft.',
  },
  application_closed: {
    code: 'CONFLICT',
    message:
      'This application has already gone out or was withdrawn; its drafts can no longer change.',
  },
  document_missing: {
    code: 'CONFLICT',
    message: 'Prepare the draft this action needs first.',
  },
  invalid_stage_transition: {
    code: 'CONFLICT',
    message: 'The application cannot move to that stage from where it is now.',
  },
  application_ai_busy: {
    code: 'CONFLICT',
    message: 'A draft for this application is still being written. Wait for it to finish.',
  },
  invalid_application: { code: 'VALIDATION_ERROR', message: 'Check the application details.' },
  invalid_document: { code: 'VALIDATION_ERROR', message: 'That draft could not be saved.' },
  invalid_destination: {
    code: 'VALIDATION_ERROR',
    message:
      'Enter a valid destination: an https link for applications, an email address for emails.',
  },
  invalid_approval: { code: 'VALIDATION_ERROR', message: 'Check the approval request.' },
  application_ai_rate_limited: {
    code: 'RATE_LIMITED',
    message: `You can write up to ${APPLICATION_AI_LIMITS.perUserPerMinute} drafts a minute and ${APPLICATION_AI_LIMITS.perUserPerDay} a day in this workspace. Try again later.`,
  },
  workspace_application_ai_rate_limited: {
    code: 'RATE_LIMITED',
    message: 'This workspace has reached its daily limit of AI drafts. Try again tomorrow.',
  },
  ai_not_configured: {
    code: 'SERVICE_UNAVAILABLE',
    message:
      'AI drafting is not configured on this deployment yet. Nothing was written; you can write the draft yourself.',
  },
  profile_incomplete: {
    code: 'CONFLICT',
    message:
      'There is no information you provided or verified that this campaign can use yet, so nothing can be written without inventing it. Add or verify your profile information first.',
  },
  ungrounded_output: {
    code: 'UPSTREAM_ERROR',
    message:
      'The AI draft could not be traced to your information, so it was discarded. Add more detail to your profile or write the draft yourself.',
  },
  ai_invalid_output: {
    code: 'UPSTREAM_ERROR',
    message: 'The AI service returned an unusable draft. Nothing was saved; try again.',
  },
  campaign_not_active: {
    code: 'CONFLICT',
    message: 'Resume the campaign first: external actions are only prepared for active campaigns.',
  },
  follow_up_not_found: { code: 'NOT_FOUND', message: 'Follow-up not found.' },
  follow_up_closed: {
    code: 'CONFLICT',
    message: 'This follow-up was already sent, cancelled or closed.',
  },
  follow_up_sending: {
    code: 'CONFLICT',
    message: 'This follow-up is being sent right now and can no longer be cancelled.',
  },
  recipient_already_contacted: {
    code: 'CONFLICT',
    message:
      'This address has already been emailed from this workspace. ZUILT never emails the same person twice.',
  },
  company_already_contacted: {
    code: 'CONFLICT',
    message:
      'This company has already been emailed for another application. ZUILT sends one email per company.',
  },
  daily_email_cap_reached: {
    code: 'RATE_LIMITED',
    message: 'Today’s email limit for this workspace is reached. More can go out tomorrow.',
  },
  invalid_email_cap: {
    code: 'VALIDATION_ERROR',
    message: 'The daily email limit must be between 1 and 100.',
  },
  invalid_outreach: {
    code: 'VALIDATION_ERROR',
    message: 'That outreach summary could not be saved.',
  },
  invalid_follow_up: {
    code: 'VALIDATION_ERROR',
    message:
      'Check the follow-up: a valid email address and a time between now and 180 days from now.',
  },
  ai_failed: {
    code: 'UPSTREAM_ERROR',
    message: 'The AI service could not write this draft right now. Nothing was saved; try again.',
  },
};

export function applicationError(
  reason: ApplicationErrorReason,
  options: { cause?: unknown; detail?: string } = {},
): AppError {
  const { code, message } = REASONS[reason];
  return new AppError(code, message, {
    details: options.detail ? { reason, detail: options.detail } : { reason },
    cause: options.cause,
    expose: true,
  });
}

export function fromApplicationDbError(error: unknown): AppError | null {
  if (typeof error !== 'object' || error === null) return null;
  const { code, message } = error as { code?: unknown; message?: unknown };
  if (typeof code !== 'string' || !code.startsWith('ZA')) return null;
  if (typeof message === 'string' && message in REASONS) {
    return applicationError(message as ApplicationErrorReason, { cause: error });
  }
  return fromOpportunityDbError(error);
}

export async function mapApplicationDbErrors<T>(promise: Promise<T>): Promise<T> {
  try {
    return await promise;
  } catch (error) {
    throw fromApplicationDbError(error) ?? error;
  }
}
