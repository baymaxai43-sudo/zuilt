import type { Metadata } from 'next';
import Link from 'next/link';
import { Card } from '@/components/ui';
import { requireAppViewer } from '@/lib/server/viewer';

export const metadata: Metadata = { title: 'Overview' };
export const dynamic = 'force-dynamic';

export default async function AppHome() {
  const viewer = await requireAppViewer('/app');
  const { active, account } = viewer;
  const canInvite = active.role === 'owner' || active.role === 'admin';
  const name = account.user.displayName;

  return (
    <div className="flex flex-col gap-6">
      <div>
        <h1 className="text-2xl font-bold tracking-tight sm:text-3xl">
          {name ? `Welcome, ${name}` : 'Welcome to ZUILT'}
        </h1>
        <p className="mt-1 text-sm text-muted">
          You are in <strong className="text-ink">{active.name}</strong> as {active.role}.
        </p>
      </div>
      <div className="grid gap-4 sm:grid-cols-2">
        <Card>
          <h2 className="text-lg font-semibold">Your workspace is ready</h2>
          <p className="mt-2 text-sm leading-relaxed text-muted">
            Your professional profile, CV library, campaigns and the ZUILT assistant will appear
            here as they are released. Nothing is shown until it is real.
          </p>
        </Card>
        <Card>
          <h2 className="text-lg font-semibold">People</h2>
          {canInvite ? (
            <>
              <p className="mt-2 text-sm text-muted">Invite someone to work in this workspace.</p>
              <Link
                href="/app/invite"
                className="mt-4 inline-flex items-center justify-center rounded-lg bg-brand px-4 py-2 text-sm font-semibold text-white hover:bg-indigo-700"
              >
                Invite people
              </Link>
            </>
          ) : (
            <p className="mt-2 text-sm text-muted">
              Only owners and admins can invite people to this workspace.
            </p>
          )}
        </Card>
      </div>
    </div>
  );
}
