import type { Metadata } from 'next';
import Link from 'next/link';
import { getProfile, listPortfolio } from '@zuilt/identity';
import {
  AddFactForm,
  PortfolioPanel,
  ProfileSections,
  ReviewQueue,
} from '@/components/profile-editor';
import { Card } from '@/components/ui';
import { defaultServices, identityCapabilities } from '@/lib/server/services';
import { toActor } from '@/lib/server/session';
import { requireAppViewer } from '@/lib/server/viewer';

export const metadata: Metadata = { title: 'Professional profile' };
export const dynamic = 'force-dynamic';

/**
 * Professional identity (spec §3.3): facts with their source, verification status and
 * confidence, a review queue for AI suggestions, and portfolio links (spec §7).
 */
export default async function ProfilePage() {
  const viewer = await requireAppViewer('/app/profile');
  const { active } = viewer;
  const sql = defaultServices.sql();
  const actor = toActor(viewer.user);
  const [profile, sources] = await Promise.all([
    getProfile(sql, actor, active.workspaceId),
    listPortfolio(sql, actor, active.workspaceId),
  ]);
  const capabilities = identityCapabilities(defaultServices.env());

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h1 className="text-2xl font-bold tracking-tight sm:text-3xl">Professional profile</h1>
          <p className="mt-1 text-sm text-muted">
            {active.name} · {profile.facts.length} confirmed · {profile.pending.length} awaiting
            review
          </p>
        </div>
        <Link href="/app/cv-library" className="text-sm font-semibold text-brand">
          ← CV Library
        </Link>
      </div>
      <ReviewQueue pending={profile.pending} workspaceId={active.workspaceId} />
      <ProfileSections facts={profile.facts} workspaceId={active.workspaceId} />
      <Card>
        <h2 className="text-lg font-semibold">Add information</h2>
        <p className="mb-4 mt-1 text-sm text-muted">
          Anything you add here is marked as provided by you.
        </p>
        <AddFactForm workspaceId={active.workspaceId} />
      </Card>
      <Card>
        <h2 className="text-lg font-semibold">Portfolio</h2>
        <p className="mb-4 mt-1 text-sm text-muted">
          Add links to your portfolio or GitHub. Extracted projects are only kept once you confirm
          them, and are only reused in campaigns after an owner or admin allows it.
        </p>
        <PortfolioPanel
          sources={sources}
          workspaceId={active.workspaceId}
          capabilities={capabilities}
          canAuthorizeReuse={active.role !== 'member'}
        />
      </Card>
    </div>
  );
}
