import type { Metadata } from 'next';
import Link from 'next/link';
import { listOpenInvitations } from '@zuilt/workspaces';
import { Alert, Card } from '@/components/ui';
import { InviteForm, RevokeInvitationButton } from '@/components/workspace-forms';
import { defaultServices } from '@/lib/server/services';
import { toActor } from '@/lib/server/session';
import { requireAppViewer } from '@/lib/server/viewer';

export const metadata: Metadata = { title: 'Invite people' };
export const dynamic = 'force-dynamic';

const dateFormat = new Intl.DateTimeFormat('en', { dateStyle: 'medium' });

export default async function InvitePeoplePage() {
  const viewer = await requireAppViewer('/app/invite');
  const { active } = viewer;
  const canInvite = active.role === 'owner' || active.role === 'admin';

  if (!canInvite) {
    return (
      <div className="mx-auto flex max-w-xl flex-col gap-4">
        <Alert tone="info">Only owners and admins can invite people to {active.name}.</Alert>
        <Link href="/app" className="text-sm font-semibold text-brand">
          Back to overview
        </Link>
      </div>
    );
  }

  const invitations = await listOpenInvitations(
    defaultServices.sql(),
    toActor(viewer.user),
    active.workspaceId,
  );

  return (
    <div className="mx-auto flex max-w-xl flex-col gap-6">
      <div>
        <Link href="/app" className="text-sm text-muted hover:text-ink">
          ← Overview
        </Link>
        <h1 className="mt-2 text-2xl font-bold tracking-tight">Invite people to {active.name}</h1>
        <p className="mt-1 text-sm text-muted">
          ZUILT creates a private link for the address you enter. Invitation emails are not sent
          automatically yet, so share the link yourself.
        </p>
      </div>
      <Card>
        <InviteForm workspaceId={active.workspaceId} />
      </Card>
      <Card>
        <h2 className="text-lg font-semibold">Open invitations</h2>
        {invitations.length === 0 ? (
          <p className="mt-2 text-sm text-muted">No open invitations.</p>
        ) : (
          <ul className="mt-4 divide-y divide-slate-200">
            {invitations.map((inv) => (
              <li key={inv.id} className="flex items-center justify-between gap-3 py-3">
                <div className="min-w-0">
                  <p className="truncate text-sm font-medium">{inv.email}</p>
                  <p className="text-xs text-muted">
                    {inv.role} · expires {dateFormat.format(new Date(inv.expiresAt))}
                  </p>
                </div>
                <RevokeInvitationButton workspaceId={active.workspaceId} invitationId={inv.id} />
              </li>
            ))}
          </ul>
        )}
      </Card>
    </div>
  );
}
