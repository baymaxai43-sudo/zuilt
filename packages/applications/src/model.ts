import type { ExternalActionType } from '@zuilt/campaigns/model';

/**
 * Application intelligence and approvals (spec §9 "Application preparation", §11): pure
 * constants and helpers shared by the backend and the web app. No I/O here.
 */

/** Draft kinds. Each kind has its own immutable version history per application. */
export const DOCUMENT_KINDS = [
  'cv_tailoring',
  'cover_letter',
  'answers',
  'outreach_message',
  'follow_up_message',
] as const;
export type DocumentKind = (typeof DOCUMENT_KINDS)[number];

export const DOCUMENT_KIND_COPY: Record<DocumentKind, { label: string; description: string }> = {
  cv_tailoring: {
    label: 'CV tailoring',
    description:
      'A summary written for this role, the parts of your record to put first, gaps against the listing and suggested improvements. Your CV file is never changed.',
  },
  cover_letter: {
    label: 'Cover letter',
    description:
      'A letter for this opening, written only from information you provided or verified.',
  },
  answers: {
    label: 'Application answers',
    description:
      'Answers to the questions the application asks. Questions your information cannot answer are left for you.',
  },
  outreach_message: {
    label: 'Outreach message',
    description: 'An email or message to a recruiter or hiring manager about this opening.',
  },
  follow_up_message: {
    label: 'Follow-up message',
    description: 'A short follow-up after you applied.',
  },
};

/** Kinds written as communications (Communication specialist). */
export const MESSAGE_KINDS = ['outreach_message', 'follow_up_message'] as const;
export type MessageKind = (typeof MESSAGE_KINDS)[number];
export const MESSAGE_CHANNELS = ['email', 'linkedin', 'other'] as const;
export type MessageChannel = (typeof MESSAGE_CHANNELS)[number];

export const APPLICATION_STAGES = [
  'draft',
  'pending_approval',
  'approved',
  'applied',
  'interviewing',
  'offer',
  'hired',
  'not_selected',
  'withdrawn',
] as const;
export type ApplicationStage = (typeof APPLICATION_STAGES)[number];

export const STAGE_COPY: Record<ApplicationStage, { label: string; tone: StageTone }> = {
  draft: { label: 'Draft', tone: 'neutral' },
  pending_approval: { label: 'Waiting for approval', tone: 'warning' },
  approved: { label: 'Approved', tone: 'brand' },
  applied: { label: 'Applied', tone: 'info' },
  interviewing: { label: 'Interviewing', tone: 'info' },
  offer: { label: 'Offer', tone: 'success' },
  hired: { label: 'Hired', tone: 'success' },
  not_selected: { label: 'Not selected', tone: 'neutral' },
  withdrawn: { label: 'Withdrawn', tone: 'neutral' },
};
export type StageTone = 'neutral' | 'brand' | 'success' | 'warning' | 'info';

/** Stages a person may set (the approval flow drives draft → pending_approval → approved). */
export const TRACKING_STAGES = [
  'applied',
  'interviewing',
  'offer',
  'hired',
  'not_selected',
  'withdrawn',
] as const;
export type TrackingStage = (typeof TRACKING_STAGES)[number];

/** Mirrors private.set_application_stage. */
export const STAGE_TRANSITIONS: Record<ApplicationStage, readonly TrackingStage[]> = {
  draft: ['applied', 'withdrawn'],
  pending_approval: ['applied', 'withdrawn'],
  approved: ['applied', 'withdrawn'],
  applied: ['interviewing', 'offer', 'hired', 'not_selected', 'withdrawn'],
  interviewing: ['offer', 'hired', 'not_selected', 'withdrawn'],
  offer: ['hired', 'not_selected', 'withdrawn'],
  hired: [],
  not_selected: [],
  withdrawn: [],
};

export function nextStages(stage: ApplicationStage): readonly TrackingStage[] {
  return STAGE_TRANSITIONS[stage];
}

/** Drafts can still change (and be approved) only before the application goes out. */
export const isPreparing = (stage: ApplicationStage): boolean =>
  stage === 'draft' || stage === 'pending_approval' || stage === 'approved';

export const APPROVAL_STATUSES = [
  'pending',
  'approved',
  'rejected',
  'superseded',
  'cancelled',
] as const;
export type ApprovalStatus = (typeof APPROVAL_STATUSES)[number];

export const APPROVAL_STATUS_COPY: Record<ApprovalStatus, string> = {
  pending: 'Waiting for approval',
  approved: 'Approved',
  rejected: 'Rejected',
  superseded: 'Replaced by a newer draft',
  cancelled: 'Cancelled',
};

export type AuthorizationKind = 'user_approval' | 'automation_limited' | 'automation_full';

export const AUTHORIZATION_COPY: Record<AuthorizationKind, string> = {
  user_approval: 'approved by a person',
  automation_limited: 'allowed by the campaign’s automation limits',
  automation_full: 'allowed by the campaign’s full automation',
};

/** External actions an application can ask for, and the drafts each one covers. */
export const ACTION_DOCUMENTS: Record<ExternalActionType, readonly DocumentKind[]> = {
  submit_application: ['cover_letter', 'answers'],
  send_email: ['outreach_message'],
  send_message: ['outreach_message'],
  send_followup: ['follow_up_message'],
};

export const ACTION_COPY: Record<
  ExternalActionType,
  { label: string; destinationLabel: string; destinationHint: string }
> = {
  submit_application: {
    label: 'Submit the application',
    destinationLabel: 'Application link',
    destinationHint: 'Defaults to the listing’s own application link.',
  },
  send_email: {
    label: 'Send the outreach email',
    destinationLabel: 'Recipient email address',
    destinationHint: 'Type the address yourself. ZUILT never guesses email addresses.',
  },
  send_message: {
    label: 'Send the outreach message',
    destinationLabel: 'Where to send it',
    destinationHint: 'A profile link or handle you have for the recipient.',
  },
  send_followup: {
    label: 'Send the follow-up',
    destinationLabel: 'Recipient email address or profile link',
    destinationHint: 'Type it yourself.',
  },
};

/** Why approval was or was not required (approvalDecision reasons, plus the M9 setter check). */
export const DECISION_REASON_COPY: Record<string, string> = {
  approval_mode: 'This campaign asks before every external action.',
  campaign_not_active: 'The campaign is not active.',
  action_not_allowed: 'The campaign’s automation does not cover this kind of action.',
  destination_not_allowed: 'The destination is not on the campaign’s allowed list.',
  destination_unknown: 'The destination could not be checked against the allowed list.',
  usage_unknown: 'Today’s action count could not be checked.',
  daily_cap_reached: 'The campaign’s daily automation limit is reached.',
  automation_setter_not_authorized:
    'The person who turned on automation is no longer an owner or admin, so a person must approve.',
  automation_limited: 'Allowed by the campaign’s automation limits.',
  automation_full: 'Allowed by the campaign’s full automation.',
};

/**
 * In this version approving records the user's authorisation only. ZUILT does not send
 * emails or submit applications until integrations are connected.
 */
export const EXTERNAL_EXECUTION_AVAILABLE = false;

export const EXECUTION_NOTICE =
  'Approving records your authorisation. ZUILT does not send or submit anything yet — sending from ZUILT is not available in this version, so apply or send it yourself and mark the application as applied.';

/** AI draft limits (private.begin_application_ai_call). */
export const APPLICATION_AI_LIMITS = {
  perUserPerMinute: 5,
  perUserPerDay: 40,
  perWorkspacePerDay: 200,
} as const;

export const MAX_APPLICATION_QUESTIONS = 10;
