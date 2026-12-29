/**
 * Integration constants shared with the web app. No I/O, no secrets.
 */

export const GMAIL_SEND_SCOPE = 'https://www.googleapis.com/auth/gmail.send';

export const INTEGRATION_STATUSES = [
  'not_configured',
  'not_connected',
  'connected',
  'reconnect_required',
] as const;
export type IntegrationStatus = (typeof INTEGRATION_STATUSES)[number];

export interface GmailIntegrationView {
  provider: 'gmail';
  /** Whether this deployment has the Google OAuth client and encryption key. */
  configured: boolean;
  status: IntegrationStatus;
  scopes: string[];
  connectedAt: string | null;
  lastUsedAt: string | null;
  disconnectedAt: string | null;
}

export const EXECUTION_STATUSES = [
  'queued',
  'waiting_for_connection',
  'sending',
  'sent',
  'failed',
  'outcome_unknown',
  'skipped',
  'cancelled',
] as const;
export type ExecutionStatus = (typeof EXECUTION_STATUSES)[number];

/** Member-facing copy for each execution status (the reason adds detail where it helps). */
export const EXECUTION_COPY: Record<
  ExecutionStatus,
  { label: string; tone: 'neutral' | 'brand' | 'success' | 'warning' | 'danger' }
> = {
  queued: { label: 'Queued to send', tone: 'brand' },
  waiting_for_connection: { label: 'Waiting for Gmail', tone: 'warning' },
  sending: { label: 'Sending', tone: 'brand' },
  sent: { label: 'Sent from Gmail', tone: 'success' },
  failed: { label: 'Not sent', tone: 'danger' },
  outcome_unknown: { label: 'Check your Sent folder', tone: 'warning' },
  skipped: { label: 'Not sent', tone: 'neutral' },
  cancelled: { label: 'Cancelled', tone: 'neutral' },
};

/** Plain-language explanations of execution reasons. Unknown reasons fall back to the label. */
export const EXECUTION_REASON_COPY: Record<string, string> = {
  gmail_not_connected:
    'Connect Gmail in Settings → Integrations. It will be sent as soon as you do.',
  gmail_reconnect_required:
    'Gmail stopped accepting ZUILT’s access. Reconnect Gmail in Settings → Integrations and it will be sent.',
  interrupted_while_sending:
    'Sending was interrupted and ZUILT could not confirm whether Gmail sent it. Check your Gmail Sent folder; ZUILT will not send it again by itself.',
  job_failed_while_sending:
    'Sending was interrupted and ZUILT could not confirm whether Gmail sent it. Check your Gmail Sent folder; ZUILT will not send it again by itself.',
  gmail_server_error:
    'Gmail answered with an error after receiving the email, so ZUILT cannot tell whether it went out. Check your Gmail Sent folder; ZUILT will not send it again by itself.',
  network_unknown:
    'The connection to Gmail dropped while sending, so ZUILT cannot tell whether it went out. Check your Gmail Sent folder; ZUILT will not send it again by itself.',
  gmail_rejected: 'Gmail refused the email. Nothing was sent.',
  gmail_rate_limited: 'Gmail asked ZUILT to slow down. It will try again shortly.',
  content_changed: 'The draft changed after it was approved, so the approved version was not sent.',
  application_closed: 'The application was closed before sending.',
  campaign_not_active: 'The campaign was paused or archived before sending.',
  sender_not_member: 'The person who asked for it is no longer in this workspace.',
  destination_not_email: 'This destination is not an email address, so ZUILT cannot send it.',
  action_not_supported: 'ZUILT cannot carry out this kind of action itself.',
  not_authorized: 'This action was not authorised.',
  encryption_key_changed:
    'The stored Gmail access can no longer be read on this deployment. Reconnect Gmail in Settings → Integrations.',
  gmail_not_configured: 'Gmail sending is not configured on this deployment yet.',
};

export function executionExplanation(
  status: ExecutionStatus,
  reason: string | null,
): string | null {
  if (reason && EXECUTION_REASON_COPY[reason]) return EXECUTION_REASON_COPY[reason]!;
  if (status === 'outcome_unknown') return EXECUTION_REASON_COPY.interrupted_while_sending!;
  return null;
}
