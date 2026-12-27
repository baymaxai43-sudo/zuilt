import type { Metadata, Route } from 'next';
import Link from 'next/link';
import { isAppError } from '@zuilt/errors';
import type { InvitationPreview } from '@zuilt/workspaces';
import { Alert, Brand, Card, NotConfiguredNotice, PageShell } from '@/components/ui';
import { AcceptInvitationButton } from '@/components/workspace-forms';
import { backendData } from '@/lib/server/backend';
import { getViewer } from '@/lib/server/viewer';

export const metadata: Metadata = { title: 'Invitation', referrer: 'no-referrer' };
export const dynamic = 'force-dynamic';

const STATUS_TEXT: Record<Exclude<InvitationPreview['status'], 'pending'>, string> = {
  expired: 'This invitation has expired. Ask the person who invited you for a new link.',
  accepted: 'This invitation has already been used.',
  revoked: 'This invitation has been withdrawn.',
};

/**
 * Invitation landing page. Works signed out (new registrants): shows which workspace
 * the link is for and sends the person to sign in / create an account with the
 * invited address, then back here to accept.
 */
export default async function InvitePage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const here = `/invite/${token}`;

  let invitation: InvitationPreview | null = null;
  try {
    // The token travels in the JSON body (never the URL), so it does not reach access logs.
    ({ invitation } = await backendData<{ invitation: InvitationPreview }>(
      '/api/invitations/preview',
      { body: { token }, session: { token: null, workspaceId: undefined } },
    ));
  } catch (error) {
    if (!(isAppError(error) && error.code === 'NOT_FOUND')) throw error;
  }

  const viewer = await getViewer();

  return (
    <PageShell>
      <Brand />
      <Card>
        {!invitation ? (
          <>
            <h1 className="text-2xl font-bold tracking-tight text-ink">Invitation not found</h1>
            <p className="mt-3 text-sm text-muted">
              This invitation link is not valid. Check that you copied the whole link.
            </p>
          </>
        ) : (
          <div className="flex flex-col gap-4">
            <div>
              <p className="text-sm text-muted">
                {invitation.invitedByName
                  ? `${invitation.invitedByName} invited you`
                  : 'You are invited'}{' '}
                to join
              </p>
              <h1 className="text-2xl font-bold tracking-tight text-ink">
                {invitation.workspaceName}
              </h1>
              <p className="mt-1 text-sm text-muted">
                as {invitation.role === 'admin' ? 'an admin' : 'a member'} · for {invitation.email}
              </p>
            </div>

            {invitation.status !== 'pending' ? (
              <Alert tone="info">{STATUS_TEXT[invitation.status]}</Alert>
            ) : viewer.status === 'not_configured' ? (
              <NotConfiguredNotice />
            ) : viewer.status === 'signed_out' ? (
              <div className="flex flex-col gap-3 sm:flex-row">
                <Link
                  href={
                    `/register?next=${encodeURIComponent(here)}&email=${encodeURIComponent(invitation.email)}` as Route
                  }
                  className="inline-flex flex-1 items-center justify-center rounded-lg bg-brand px-4 py-2 text-sm font-semibold text-white hover:bg-brand-700"
                >
                  Create account
                </Link>
                <Link
                  href={`/login?next=${encodeURIComponent(here)}` as Route}
                  className="inline-flex flex-1 items-center justify-center inline-flex h-10 items-center justify-center rounded-control border border-line-strong bg-white px-4 text-sm font-semibold text-ink shadow-card transition-colors hover:bg-slate-50"
                >
                  Sign in
                </Link>
              </div>
            ) : viewer.user.email?.toLowerCase() !== invitation.email.toLowerCase() ? (
              <Alert>
                You are signed in as {viewer.user.email}. This invitation is for {invitation.email};
                sign out and sign in with that address to accept it.
              </Alert>
            ) : (
              <AcceptInvitationButton token={token} label={`Join ${invitation.workspaceName}`} />
            )}
          </div>
        )}
      </Card>
    </PageShell>
  );
}
