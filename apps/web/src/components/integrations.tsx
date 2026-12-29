'use client';

import { useRouter } from 'next/navigation';
import { useState } from 'react';
import type { GmailIntegrationView } from '@zuilt/integrations/model';
import { api } from '@/lib/client/api';
import { Alert, Badge, Button, Card, CardHeader, Icon, type BadgeTone } from './ui';

/**
 * Settings → Integrations (M10): the member's own Gmail connection. Send-only: ZUILT asks
 * Google for permission to send email and nothing else — it cannot read the inbox. Connecting
 * opens Google's consent screen (the backend creates the state and PKCE verifier); the
 * browser never sees a token. Disconnecting revokes the access at Google and deletes it.
 */

const STATUS: Record<GmailIntegrationView['status'], { label: string; tone: BadgeTone }> = {
  not_configured: { label: 'Not configured', tone: 'neutral' },
  not_connected: { label: 'Not connected', tone: 'neutral' },
  connected: { label: 'Connected', tone: 'success' },
  reconnect_required: { label: 'Reconnect needed', tone: 'warning' },
};

const when = (iso: string) =>
  new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });

export function GmailIntegrationCard({
  workspaceId,
  gmail,
}: {
  workspaceId: string;
  gmail: GmailIntegrationView;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const base = `/api/workspaces/${workspaceId}/integrations/gmail`;
  const status = STATUS[gmail.status];

  async function connect() {
    setBusy(true);
    setError(null);
    const res = await api<{ authorizationUrl: string }>(`${base}/connect`, { body: {} });
    if (!res.ok) {
      setBusy(false);
      setError(res.error.message);
      return;
    }
    // Google's consent screen; it returns to the backend, which brings the browser back here.
    window.location.assign(res.data.authorizationUrl);
  }

  async function disconnect() {
    if (
      !window.confirm(
        'Disconnect Gmail? ZUILT’s access is revoked at Google. Approved emails that have not gone out yet will wait until you connect again.',
      )
    ) {
      return;
    }
    setBusy(true);
    setError(null);
    const res = await api<{ revoke: string }>(`${base}/disconnect`, { body: {} });
    setBusy(false);
    if (!res.ok) setError(res.error.message);
    else router.refresh();
  }

  return (
    <Card>
      <CardHeader
        title={
          <span className="inline-flex items-center gap-2">
            <Icon name="mail" className="h-5 w-5 text-brand" /> Gmail
          </span>
        }
        description="Send the emails you approve — outreach, follow-ups and applications sent to an email address — from your own Gmail account."
        actions={<Badge tone={status.tone}>{status.label}</Badge>}
      />
      <div className="flex flex-col gap-4 text-sm">
        {error ? <Alert>{error}</Alert> : null}
        <ul className="flex flex-col gap-1.5 text-muted">
          <li>
            • Send-only: ZUILT can send email as you. It cannot read, search or delete your mail.
          </li>
          <li>
            • Nothing is sent without an approval (by you, or by Autopilot if an owner or admin
            turned it on for the campaign).
          </li>
          <li>
            • Each approved email is sent once, exactly as approved. If a draft changes after
            approval, it is not sent.
          </li>
          <li>
            • Your connection is yours alone: other members of this workspace send from their own
            Gmail.
          </li>
        </ul>

        {gmail.status === 'not_configured' ? (
          <Alert tone="info">
            Gmail is not configured on this deployment yet. Everything else works; you can copy
            approved drafts and send them yourself.
          </Alert>
        ) : null}
        {gmail.status === 'reconnect_required' ? (
          <Alert tone="warning">
            Gmail stopped accepting ZUILT’s access (it may have been revoked in your Google
            account). Reconnect to send the emails that are waiting.
          </Alert>
        ) : null}
        {gmail.status === 'connected' ? (
          <dl className="grid gap-3 sm:grid-cols-2">
            {gmail.connectedAt ? (
              <div>
                <dt className="text-muted">Connected</dt>
                <dd className="font-medium">{when(gmail.connectedAt)}</dd>
              </div>
            ) : null}
            <div>
              <dt className="text-muted">Last email sent</dt>
              <dd className="font-medium">
                {gmail.lastUsedAt ? when(gmail.lastUsedAt) : 'Not yet'}
              </dd>
            </div>
          </dl>
        ) : null}

        <div className="flex flex-wrap gap-2">
          {gmail.status === 'not_connected' || gmail.status === 'reconnect_required' ? (
            <Button disabled={busy} onClick={() => void connect()}>
              {gmail.status === 'reconnect_required' ? 'Reconnect Gmail' : 'Connect Gmail'}
            </Button>
          ) : null}
          {gmail.status === 'connected' || gmail.status === 'reconnect_required' ? (
            <Button variant="ghost" disabled={busy} onClick={() => void disconnect()}>
              Disconnect
            </Button>
          ) : null}
        </div>
        <p className="text-xs text-muted">
          You can also remove ZUILT’s access at any time from your Google Account’s security
          settings.
        </p>
      </div>
    </Card>
  );
}
