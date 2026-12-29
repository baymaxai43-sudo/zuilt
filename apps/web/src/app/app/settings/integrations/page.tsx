import type { Metadata, Route } from 'next';
import Link from 'next/link';
import type { GmailIntegrationView } from '@zuilt/integrations/model';
import { GmailIntegrationCard } from '@/components/integrations';
import { Alert, PageHeader } from '@/components/ui';
import { backendData } from '@/lib/server/backend';
import { requireAppViewer } from '@/lib/server/viewer';

export const metadata: Metadata = { title: 'Integrations' };
export const dynamic = 'force-dynamic';

type Props = { searchParams: Promise<{ gmail?: string; reason?: string }> };

/** What the OAuth callback reports back (only these slugs; never codes or tokens). */
const CALLBACK_ERRORS: Record<string, string> = {
  access_denied: 'Gmail was not connected: access was not granted on Google’s screen.',
  invalid_state:
    'That connection attempt expired or was already used. Start again with Connect Gmail.',
  scope_missing:
    'Gmail was not connected: ZUILT needs permission to send email. Try again and allow sending.',
  exchange_failed: 'Google did not complete the connection. Try again in a moment.',
  not_configured: 'Gmail is not configured on this deployment yet.',
  server_error: 'Something went wrong while connecting Gmail. Try again in a moment.',
};

/** Settings → Integrations: the member's own connections (M10: Gmail, send-only). */
export default async function IntegrationsPage({ searchParams }: Props) {
  const viewer = await requireAppViewer('/app/settings/integrations');
  const { active } = viewer;
  const { gmail: result, reason } = await searchParams;
  const { gmail } = await backendData<{ gmail: GmailIntegrationView }>(
    `/api/workspaces/${active.workspaceId}/integrations`,
  );

  return (
    <div className="flex flex-col gap-6">
      <div>
        <Link
          href={'/app/settings' as Route}
          className="inline-flex items-center gap-1 text-sm font-medium text-muted transition-colors hover:text-ink"
        >
          ← Workspace settings
        </Link>
      </div>
      <PageHeader
        eyebrow="Settings"
        title="Integrations"
        description={
          <>
            Accounts you connect for{' '}
            <strong className="font-semibold text-ink">{active.name}</strong>. Connections are
            personal: only you can see or use yours.
          </>
        }
      />
      {result === 'connected' && gmail.status === 'connected' ? (
        <Alert tone="success">Gmail is connected. Approved emails will be sent from it.</Alert>
      ) : null}
      {result === 'error' ? (
        <Alert>{CALLBACK_ERRORS[reason ?? ''] ?? CALLBACK_ERRORS.server_error}</Alert>
      ) : null}
      <GmailIntegrationCard workspaceId={active.workspaceId} gmail={gmail} />
    </div>
  );
}
