import type { Metadata, Route } from 'next';
import type { CampaignFilter, CampaignView } from '@zuilt/campaigns';
import { CampaignCard } from '@/components/campaign-card';
import { ButtonLink, EmptyState, Icon, PageHeader, Tabs } from '@/components/ui';
import { backendData } from '@/lib/server/backend';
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
  const { campaigns } = await backendData<{ campaigns: CampaignView[] }>(
    `/api/workspaces/${active.workspaceId}/campaigns?filter=${filter}`,
  );

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        eyebrow={active.name}
        title="Campaigns"
        description="Each campaign has its own target, CVs, context and automation settings."
        actions={
          <ButtonLink href={'/app/campaigns/new' as Route}>
            <Icon name="plus" className="h-4 w-4" />
            New campaign
          </ButtonLink>
        }
      />
      <Tabs
        label="Campaign views"
        items={TABS.map((t) => ({
          href: (t.view === 'current' ? '/app/campaigns' : '/app/campaigns?view=archived') as Route,
          label: t.label,
          current: filter === t.view,
        }))}
      />
      {campaigns.length === 0 ? (
        <EmptyState
          icon="campaign"
          title={filter === 'archived' ? 'No archived campaigns' : 'No campaigns yet'}
          description={
            filter === 'archived'
              ? 'Archived campaigns appear here and can be restored.'
              : 'Create a campaign for each goal, for example “Frontend Developer — Remote — United Kingdom”.'
          }
          action={
            filter === 'archived' ? null : (
              <ButtonLink href={'/app/campaigns/new' as Route}>
                <Icon name="plus" className="h-4 w-4" />
                Create your first campaign
              </ButtonLink>
            )
          }
        />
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
