import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import type { PendingInvitation } from '@zuilt/workspaces';
import { SignOutButton } from '@/components/auth-forms';
import { Alert, Badge, Brand, Card, PageShell } from '@/components/ui';
import { AcceptInvitationButton, CreateWorkspaceForm } from '@/components/workspace-forms';
import { backendData } from '@/lib/server/backend';
import { nextStepFor, requireSignedIn } from '@/lib/server/viewer';

export const metadata: Metadata = { title: 'Set up your workspace' };
export const dynamic = 'force-dynamic';

const dateFormat = new Intl.DateTimeFormat('en', { dateStyle: 'medium' });

/** Gate: a signed-in user without a workspace must create one or accept an invitation. */
export default async function WorkspaceStep() {
  const viewer = await requireSignedIn('/onboarding/workspace');
  if (!viewer.account.needsWorkspace) redirect(nextStepFor(viewer));
  const { invitations } = await backendData<{ invitations: PendingInvitation[] }>(
    '/api/me/invitations',
  );

  return (
    <PageShell>
      <div className="flex items-center justify-between">
        <Brand />
        <SignOutButton />
      </div>
      <div>
        <Badge tone="brand">Step 1 of 2</Badge>
        <h1 className="mt-3 text-2xl font-bold tracking-tight text-ink sm:text-[1.75rem]">
          Set up your workspace
        </h1>
        <p className="mt-1 text-sm text-muted">
          Everything in ZUILT (your profile, CVs, campaigns) lives in a workspace. Create one, or
          join a workspace you were invited to.
        </p>
      </div>

      {invitations.length > 0 ? (
        <Card>
          <h2 className="mb-4 text-lg font-semibold">Invitations for {viewer.user.email}</h2>
          <ul className="flex flex-col gap-4">
            {invitations.map((inv) => (
              <li key={inv.id} className="flex flex-col gap-3 rounded-xl border border-line p-4">
                <div>
                  <p className="font-semibold">{inv.workspaceName}</p>
                  <p className="text-sm text-muted">
                    Join as {inv.role}
                    {inv.invitedByName ? `, invited by ${inv.invitedByName}` : ''} · expires{' '}
                    {dateFormat.format(new Date(inv.expiresAt))}
                  </p>
                </div>
                <AcceptInvitationButton invitationId={inv.id} />
              </li>
            ))}
          </ul>
        </Card>
      ) : null}

      {!viewer.user.emailConfirmed ? (
        <Alert tone="info">Confirm your email address to see invitations sent to it.</Alert>
      ) : null}

      <Card>
        <h2 className="mb-4 text-lg font-semibold">Create a workspace</h2>
        <CreateWorkspaceForm />
      </Card>
    </PageShell>
  );
}
