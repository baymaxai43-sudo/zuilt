import type { Metadata, Route } from 'next';
import Link from 'next/link';
import { listCampaigns, type CampaignFilter } from '@zuilt/campaigns';
import { CampaignCard } from '@/components/campaign-card';
import { Card } from '@/components/ui';
import { defaultServices } from '@/lib/server/services';
import { toActor } from '@/lib/server/session';
import { requireAppViewer } from '@/lib/server/viewer';

export const metadata: Metadata = { title: 'Campaigns' };
export const dynamic = 'force-dynamic';

type Props = { searchParams: Promise<{ view?: string }> };

const TABS: { view: CampaignFilter; label: string }[] = [
  { view: 'current', label: 'Active and paused' },
  { view: 'archived', label: 'Archived' },
];

/** Campaigns (spec §3.4, §4.5): independent opportunity-seeking objectives. */
export default async function CampaignsPage({ searchParams }: Props) {
  const viewer = await requireAppViewer('/app/campaigns');
  const { active } = viewer;
  const { view } = await searchParams;
  const filter: CampaignFilter = view === 'archived' ? 'archived' : 'current';
  const campaigns = await listCampaigns(
    defaultServices.sql(),
    toActor(viewer.user),
    active.workspaceId,
    filter,
  );

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h1 className="text-2xl font-bold tracking-tight sm:text-3xl">Campaigns</h1>
          <p className="mt-1 text-sm text-muted">
            {active.name} · each campaign has its own target, CVs, context and settings
          </p>
        </div>
        <Link
          href={'/app/campaigns/new' as Route}
          className="inline-flex items-center justify-center rounded-lg bg-brand px-4 py-2 text-sm font-semibold text-white hover:bg-indigo-700"
        >
          New campaign
        </Link>
      </div>
      <nav aria-label="Campaign views" className="flex gap-2">
        {TABS.map((t) => (
          <Link
            key={t.view}
            href={
              (t.view === 'current' ? '/app/campaigns' : '/app/campaigns?view=archived') as Route
            }
            aria-current={filter === t.view ? 'page' : undefined}
            className={`rounded-full px-3 py-1 text-sm ${
              filter === t.view ? 'bg-slate-900 text-white' : 'bg-slate-100 text-muted'
            }`}
          >
            {t.label}
          </Link>
        ))}
      </nav>
      {campaigns.length === 0 ? (
        <Card>
          <h2 className="text-lg font-semibold">
            {filter === 'archived' ? 'No archived campaigns' : 'No campaigns yet'}
          </h2>
          <p className="mt-2 text-sm text-muted">
            {filter === 'archived'
              ? 'Archived campaigns appear here and can be restored.'
              : 'Create a campaign for each goal, for example “Frontend Developer — Remote — United Kingdom”.'}
          </p>
        </Card>
      ) : (
        <ul className="grid gap-4 lg:grid-cols-2">
          {campaigns.map((c) => (
            <CampaignCard key={c.id} campaign={c} />
          ))}
        </ul>
      )}
    </div>
  );
}
