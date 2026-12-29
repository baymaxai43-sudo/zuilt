import type { Metadata, Route } from 'next';
import Link from 'next/link';
import type { ApplicationFilter, ApplicationSummary, ApprovalView } from '@zuilt/applications';
import { DOCUMENT_KIND_COPY } from '@zuilt/applications/model';
import { PendingApprovals, StageBadge } from '@/components/applications';
import { Card, CardHeader, EmptyState, PageHeader, Tabs } from '@/components/ui';
import { backendData } from '@/lib/server/backend';
import { requireAppViewer } from '@/lib/server/viewer';

export const metadata: Metadata = { title: 'Applications' };
export const dynamic = 'force-dynamic';

type Props = { searchParams: Promise<{ view?: string }> };

const TABS: { view: ApplicationFilter; label: string }[] = [
  { view: 'active', label: 'In progress' },
  { view: 'closed', label: 'Closed' },
  { view: 'all', label: 'All' },
];

/**
 * Applications (spec §4.2, §9, §11, M9): approvals waiting for a decision, then every
 * application with its stage and drafts. Applications are prepared from a campaign's
 * opportunities.
 */
export default async function ApplicationsPage({ searchParams }: Props) {
  const viewer = await requireAppViewer('/app/applications');
  const { active } = viewer;
  const { view } = await searchParams;
  const filter: ApplicationFilter = view === 'closed' || view === 'all' ? view : 'active';
  const ws = `/api/workspaces/${active.workspaceId}`;
  const [{ applications }, { approvals }] = await Promise.all([
    backendData<{ applications: ApplicationSummary[] }>(`${ws}/applications?filter=${filter}`),
    backendData<{ approvals: ApprovalView[] }>(`${ws}/approvals?filter=pending`),
  ]);

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        eyebrow={active.name}
        title="Applications"
        description="Tailored drafts for the openings you chose, and the approvals you give before anything would be sent on your behalf."
      />

      {approvals.length ? (
        <Card>
          <CardHeader
            title={`Waiting for approval (${approvals.length})`}
            description="Approved emails are sent from the Gmail of the person who asked, once and exactly as approved. Nothing goes out without an approval."
          />
          <PendingApprovals workspaceId={active.workspaceId} approvals={approvals} />
        </Card>
      ) : null}

      <Tabs
        label="Application views"
        items={TABS.map((t) => ({
          href: (t.view === 'active'
            ? '/app/applications'
            : `/app/applications?view=${t.view}`) as Route,
          label: t.label,
          current: filter === t.view,
        }))}
      />

      {applications.length === 0 ? (
        <EmptyState
          icon="send"
          title={filter === 'closed' ? 'No closed applications' : 'No applications yet'}
          description="Open a campaign, shortlist an opportunity and choose “Prepare application”. Or ask the agent to prepare applications for your shortlist."
        />
      ) : (
        <ul className="grid gap-3">
          {applications.map((a) => (
            <li
              key={a.id}
              className="group relative rounded-card border border-line bg-white p-5 shadow-card transition hover:border-brand-200 hover:shadow-raised"
            >
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0">
                  <Link
                    href={`/app/applications/${a.id}` as Route}
                    className="font-semibold text-ink after:absolute after:inset-0 after:rounded-card group-hover:text-brand"
                  >
                    {a.opportunity.title}
                  </Link>
                  <p className="text-sm text-ink/80">
                    {a.opportunity.company ?? 'Company not stated'}
                    {a.opportunity.location ? ` · ${a.opportunity.location}` : ''}
                  </p>
                  <p className="text-xs text-muted">
                    {a.campaignName}
                    {a.cvLabel ? ` · CV ${a.cvLabel}` : ''}
                  </p>
                </div>
                <div className="flex flex-col items-end gap-1">
                  <StageBadge stage={a.stage} />
                  {a.pendingApprovals ? (
                    <span className="text-xs text-amber-800">
                      {a.pendingApprovals} waiting for approval
                    </span>
                  ) : null}
                </div>
              </div>
              <p className="mt-3 text-xs text-muted">
                {a.documents.length
                  ? `Drafts: ${a.documents.map((d) => `${DOCUMENT_KIND_COPY[d.kind].label} v${d.version}`).join(', ')}`
                  : 'No drafts yet'}
              </p>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
