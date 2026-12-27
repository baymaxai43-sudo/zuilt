import type { Metadata, Route } from 'next';
import Link from 'next/link';
import { CampaignForm } from '@/components/campaigns';
import { Card } from '@/components/ui';
import { requireAppViewer } from '@/lib/server/viewer';

export const metadata: Metadata = { title: 'New campaign' };
export const dynamic = 'force-dynamic';

export default async function NewCampaignPage() {
  const viewer = await requireAppViewer('/app/campaigns/new');
  const { active } = viewer;
  return (
    <div className="flex flex-col gap-6">
      <div>
        <Link
          href={'/app/campaigns' as Route}
          className="inline-flex items-center gap-1 text-sm font-medium text-muted transition-colors hover:text-ink"
        >
          ← Campaigns
        </Link>
        <h1 className="mt-2 text-2xl font-bold tracking-tight text-ink sm:text-[1.75rem]">
          New campaign
        </h1>
        <p className="mt-1 text-sm text-muted">{active.name}</p>
      </div>
      <Card>
        <CampaignForm
          workspaceId={active.workspaceId}
          canEnableAutomation={active.role !== 'member'}
        />
      </Card>
    </div>
  );
}
