import type { WorkspaceRole } from '@zuilt/workspaces';

/**
 * Campaign vocabulary, lifecycle and permission rules (spec §3.4, §4.5). The database
 * (20261226000000_campaign_management.sql) enforces the same rules; this module mirrors
 * them for the UI and early, clean errors, and a test checks both agree.
 */

export const WORK_ARRANGEMENTS = ['remote', 'hybrid', 'onsite'] as const;
export type WorkArrangement = (typeof WORK_ARRANGEMENTS)[number];

export const EMPLOYMENT_TYPES = [
  'full_time',
  'part_time',
  'contract',
  'freelance',
  'internship',
  'temporary',
] as const;
export type EmploymentType = (typeof EMPLOYMENT_TYPES)[number];

/** Same levels as the identity's `experience_level` fact. */
export const CAMPAIGN_EXPERIENCE_LEVELS = [
  'student',
  'entry',
  'junior',
  'mid',
  'senior',
  'lead',
  'executive',
] as const;
export type CampaignExperienceLevel = (typeof CAMPAIGN_EXPERIENCE_LEVELS)[number];

export const SALARY_PERIODS = ['year', 'month', 'week', 'day', 'hour'] as const;
export type SalaryPeriod = (typeof SALARY_PERIODS)[number];

export const DISCOVERY_FREQUENCIES = ['manual', 'daily', 'weekly'] as const;
export type DiscoveryFrequency = (typeof DISCOVERY_FREQUENCIES)[number];

/**
 * Automation permission (spec §11). Recorded and audited in M5; enforced by the
 * approval flow (M9) and the durable execution engine (M10) through
 * `campaignRequiresApproval`.
 */
export const AUTOMATION_MODES = ['approval_required', 'limited', 'full'] as const;
export type AutomationMode = (typeof AUTOMATION_MODES)[number];

/** Actions that represent the user externally (spec §11 "External execution"). */
export const EXTERNAL_ACTION_TYPES = [
  'send_email',
  'submit_application',
  'send_message',
  'send_followup',
] as const;
export type ExternalActionType = (typeof EXTERNAL_ACTION_TYPES)[number];

export const AUTOMATION_DAILY_CAP_MAX = 100;

/** Whether approvals are granted automatically ("Autopilot") for this mode. */
export const isAutopilot = (mode: AutomationMode): boolean => mode !== 'approval_required';

export const AUTOMATION_MODE_COPY: Record<AutomationMode, { label: string; description: string }> =
  {
    approval_required: {
      label: 'Ask first',
      description:
        'Ask before every external action. ZUILT prepares emails and applications, but nothing is sent or submitted until you approve it.',
    },
    limited: {
      label: 'Autopilot within limits',
      description:
        'Approvals are granted automatically only for the action types you allow, only to the destinations you list, and never more than your daily cap. Everything else still waits for your approval. Every automatic approval is recorded in the audit log.',
    },
    full: {
      label: 'Autopilot',
      description:
        'Approvals are granted automatically without asking you first: ZUILT’s agents may send emails, messages and follow-ups and submit applications on your behalf. They act as you, to employers you have not reviewed, and sent messages cannot be unsent. Every automatic approval is recorded in the audit log. Only owners and admins can turn Autopilot on; anyone can switch back to asking first.',
    },
  };

export const CONTEXT_KINDS = ['note', 'preference', 'constraint'] as const;
export type ContextKind = (typeof CONTEXT_KINDS)[number];

export const CAMPAIGN_STATUSES = ['active', 'paused', 'archived'] as const;
export type CampaignStatus = (typeof CAMPAIGN_STATUSES)[number];

export const STATUS_ACTIONS = ['pause', 'resume', 'archive', 'restore'] as const;
export type StatusAction = (typeof STATUS_ACTIONS)[number];

/** Limits enforced by the database. */
export const CAMPAIGN_LIMITS = {
  campaignsPerWorkspace: 100,
  cvsPerCampaign: 5,
  contextPerCampaign: 200,
  factsPerCampaign: 200,
} as const;

/**
 * Lifecycle: active ⇄ paused; active|paused → archived; archived → paused (restore
 * never goes straight back to active, so nothing resumes by surprise).
 */
export function nextStatus(status: CampaignStatus, action: StatusAction): CampaignStatus | null {
  switch (action) {
    case 'pause':
      return status === 'active' ? 'paused' : null;
    case 'resume':
      return status === 'paused' ? 'active' : null;
    case 'archive':
      return status === 'archived' ? null : 'archived';
    case 'restore':
      return status === 'archived' ? 'paused' : null;
  }
}

export interface CampaignPermissions {
  /** Edit target, preferences, settings, CVs, context and campaign facts. */
  canEdit: boolean;
  canPause: boolean;
  canResume: boolean;
  canArchive: boolean;
  canRestore: boolean;
  canDelete: boolean;
  /** Owners/admins may set limited or full automation; anyone may set approval_required. */
  canSetAutomation: boolean;
  /** Why delete is not possible right now, when the caller could otherwise delete. */
  deleteBlockedReason: 'campaign_active' | null;
}

/** Owners, admins and the campaign's creator may archive, restore and delete it. */
export function canManageCampaign(
  role: WorkspaceRole,
  createdBy: string | null,
  userId: string,
): boolean {
  return role !== 'member' || createdBy === userId;
}

export function campaignPermissions(
  role: WorkspaceRole,
  campaign: { status: CampaignStatus; createdBy: string | null },
  userId: string,
): CampaignPermissions {
  const manage = canManageCampaign(role, campaign.createdBy, userId);
  const { status } = campaign;
  return {
    canEdit: status !== 'archived',
    canPause: nextStatus(status, 'pause') !== null,
    canResume: nextStatus(status, 'resume') !== null,
    canArchive: manage && nextStatus(status, 'archive') !== null,
    canRestore: manage && nextStatus(status, 'restore') !== null,
    canDelete: manage && status !== 'active',
    canSetAutomation: status !== 'archived' && role !== 'member',
    deleteBlockedReason: manage && status === 'active' ? 'campaign_active' : null,
  };
}

/** Human label for enum values ("full_time" → "Full time"). */
export function optionLabel(value: string): string {
  const text = value.replace(/_/g, ' ');
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** Whether `role` may switch a campaign to `mode` (lowering to approval_required is always allowed). */
export function canSetAutomationMode(role: WorkspaceRole, mode: AutomationMode): boolean {
  return mode === 'approval_required' || role !== 'member';
}

export interface CampaignAutomation {
  mode: AutomationMode;
  /** limited only: most external actions per day. */
  dailyCap: number | null;
  /** limited only: action types allowed without asking. */
  allowedActions: ExternalActionType[];
  /** limited only: host names allowed without asking; empty = any destination. */
  allowedDestinations: string[];
  setBy: string | null;
  setAt: string | null;
}

export interface ExternalAction {
  type: ExternalActionType;
  /** Where it goes: an email address, a URL or a host name. */
  destination?: string | null;
}

/** Host of an email address, URL or bare host name; null when it cannot be read. */
export function destinationHost(destination: string | null | undefined): string | null {
  if (!destination) return null;
  const value = destination.trim().toLowerCase();
  if (!value) return null;
  // An email address (a URL with user info, e.g. https://user@host/path, is not one).
  if (/^[^@\s/:]+@[^@\s/:]+$/.test(value)) return value.split('@')[1]!.replace(/\.$/, '') || null;
  try {
    const url = new URL(value.includes('://') ? value : `https://${value}`);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    return url.hostname.replace(/\.$/, '') || null;
  } catch {
    return null;
  }
}

function hostAllowed(host: string, allowed: readonly string[]): boolean {
  return allowed.some((a) => host === a || host.endsWith(`.${a}`));
}

export type ApprovalReason =
  | 'campaign_not_active'
  | 'approval_mode'
  | 'action_not_allowed'
  | 'destination_not_allowed'
  | 'destination_unknown'
  | 'usage_unknown'
  | 'daily_cap_reached'
  | 'automation_limited'
  | 'automation_full'
  | 'workspace_manual_approval';

/**
 * Whether an external action on this campaign needs the user's explicit approval
 * (spec §11). Conservative: anything not clearly permitted needs approval. M5 only
 * records the mode; M9 (approvals) and M10 (execution engine) must call this before
 * every external action, and pass today's count of external actions for the campaign
 * so the daily cap can be checked (without it, limited mode asks).
 */
export function approvalDecision(
  campaign: {
    status: CampaignStatus;
    automation: Pick<
      CampaignAutomation,
      'mode' | 'dailyCap' | 'allowedActions' | 'allowedDestinations'
    >;
    /**
     * Phase 5: the workspace's manual-approval switch. When on, every external action asks
     * first, whatever the campaign's own mode (mirrors private.approval_decision).
     */
    manualApproval?: boolean;
  },
  action: ExternalAction,
  usage?: { externalActionsToday: number },
): { required: boolean; reason: ApprovalReason } {
  const a = campaign.automation;
  if (campaign.status !== 'active') return { required: true, reason: 'campaign_not_active' };
  if (!(EXTERNAL_ACTION_TYPES as readonly string[]).includes(action.type)) {
    return { required: true, reason: 'action_not_allowed' };
  }
  if (campaign.manualApproval) return { required: true, reason: 'workspace_manual_approval' };
  if (a.mode === 'full') return { required: false, reason: 'automation_full' };
  if (a.mode !== 'limited') return { required: true, reason: 'approval_mode' };
  if (!a.allowedActions.includes(action.type))
    return { required: true, reason: 'action_not_allowed' };
  if (a.allowedDestinations.length > 0) {
    const host = destinationHost(action.destination);
    if (!host) return { required: true, reason: 'destination_unknown' };
    if (!hostAllowed(host, a.allowedDestinations)) {
      return { required: true, reason: 'destination_not_allowed' };
    }
  }
  if (a.dailyCap === null || !usage || !Number.isFinite(usage.externalActionsToday)) {
    return { required: true, reason: 'usage_unknown' };
  }
  if (usage.externalActionsToday >= a.dailyCap)
    return { required: true, reason: 'daily_cap_reached' };
  return { required: false, reason: 'automation_limited' };
}

export function campaignRequiresApproval(
  campaign: Parameters<typeof approvalDecision>[0],
  action: ExternalAction,
  usage?: { externalActionsToday: number },
): boolean {
  return approvalDecision(campaign, action, usage).required;
}
