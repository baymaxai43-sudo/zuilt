import type { Metadata, Route } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { AppError } from '@zuilt/errors';
import type { CampaignContextBundle } from '@zuilt/campaigns';
import { AUTOMATION_MODE_COPY } from '@zuilt/campaigns/model';
import type { CvView } from '@zuilt/identity';
import type { CampaignOpportunities } from '@zuilt/opportunities';
import type { ApplicationSummary } from '@zuilt/applications';
import { AutopilotBanner } from '@/components/applications';
import { uuidParam } from '@zuilt/workspaces/schemas';
import { CampaignStatusBadge, targetLine } from '@/components/campaign-card';
import {
  CampaignContextPanel,
  CampaignCvPicker,
  CampaignFactsPanel,
  CampaignForm,
  CampaignLifecycle,
} from '@/components/campaigns';
import { CampaignOpportunitiesPanel } from '@/components/opportunities';
import { CATEGORY_FORMS } from '@/components/profile-editor';
import { Alert, Card } from '@/components/ui';
import { backendData } from '@/lib/server/backend';
import { requireAppViewer } from '@/lib/server/viewer';

/** GET /api/workspaces/:workspaceId/campaigns/:campaignId (see docs/api.md). */
interface CampaignDetailResponse {
  campaign: CampaignContextBundle['campaign'];
  context: CampaignContextBundle['context'];
  facts: CampaignContextBundle['campaignFacts'];
  available: {
    identityFacts: CampaignContextBundle['identityFacts'];
    portfolioProjects: CampaignContextBundle['portfolioProjects'];
  };
}

export const metadata: Metadata = { title: 'Campaign' };
export const dynamic = 'force-dynamic';

type Props = { params: Promise<{ campaignId: string }> };

export default async function CampaignPage({ params }: Props) {
  const { campaignId: raw } = await params;
  const parsed = uuidParam.safeParse(raw);
  if (!parsed.success) notFound();
  const viewer = await requireAppViewer(`/app/campaigns/${parsed.data}`);
  const { active } = viewer;
  const ws = `/api/workspaces/${active.workspaceId}`;
  let bundle: CampaignContextBundle;
  try {
    const detail = await backendData<CampaignDetailResponse>(`${ws}/campaigns/${parsed.data}`);
    bundle = {
      campaign: detail.campaign,
      context: detail.context,
      campaignFacts: detail.facts,
      identityFacts: detail.available.identityFacts,
      portfolioProjects: detail.available.portfolioProjects,
    };
  } catch (error) {
    if (error instanceof AppError && error.code === 'NOT_FOUND') notFound();
    throw error;
  }
  const [{ cvs }, opportunities, { applications }] = await Promise.all([
    backendData<{ cvs: CvView[] }>(`${ws}/cvs`),
    backendData<CampaignOpportunities>(`${ws}/campaigns/${parsed.data}/opportunities`),
    backendData<{ applications: ApplicationSummary[] }>(
      `${ws}/applications?filter=all&campaignId=${parsed.data}`,
    ),
  ]);
  const applicationsByOpportunity = Object.fromEntries(
    applications.map((a) => [a.opportunity.id, { id: a.id, stage: a.stage }]),
  );
  const { campaign: c } = bundle;

  return (
    <div className="flex flex-col gap-6">
      <div>
        <Link
          href={'/app/campaigns' as Route}
          className="inline-flex items-center gap-1 text-sm font-medium text-muted transition-colors hover:text-ink"
        >
          ← Campaigns
        </Link>
        <div className="mt-2 flex flex-wrap items-center gap-3">
          <h1 className="text-2xl font-bold tracking-tight text-ink sm:text-[1.75rem]">{c.name}</h1>
          <CampaignStatusBadge status={c.status} />
        </div>
        <p className="mt-1 text-sm text-muted">
          {c.targetRole}
          {targetLine(c) ? ` · ${targetLine(c)}` : ''}
        </p>
        {c.status !== 'archived' ? (
          <Link
            href={`/app/agent?campaign=${c.id}` as Route}
            className="mt-2 inline-flex text-sm font-semibold text-brand"
          >
            Talk to the assistant about this campaign →
          </Link>
        ) : null}
        <p className="mt-1 text-xs text-muted">
          Automation: {AUTOMATION_MODE_COPY[c.automation.mode].label}
          {c.automation.setAt ? ` · set ${c.automation.setAt.slice(0, 10)}` : ''}
        </p>
      </div>
      {c.status !== 'archived' ? (
        <AutopilotBanner
          workspaceId={active.workspaceId}
          campaignId={c.id}
          mode={c.automation.mode}
          canChange
        />
      ) : null}
      {c.status === 'archived' ? (
        <Alert tone="info">This campaign is archived and read-only. Restore it to change it.</Alert>
      ) : null}

      <Card>
        <h2 className="text-base font-semibold tracking-tight text-ink sm:text-lg">
          Opportunities
        </h2>
        <p className="mb-4 mt-1 text-sm text-muted">
          Real openings found for this campaign, each with the link it came from and when it was
          retrieved. Scores are rule-based estimates from the listing text, not guarantees. Prepare
          an application to get tailored drafts.
        </p>
        <CampaignOpportunitiesPanel
          workspaceId={active.workspaceId}
          campaignId={c.id}
          initial={opportunities}
          canSearch={c.status === 'active'}
          canEdit={c.permissions.canEdit}
          applications={applicationsByOpportunity}
        />
      </Card>

      <Card>
        <h2 className="text-base font-semibold tracking-tight text-ink sm:text-lg">
          CVs for this campaign
        </h2>
        <p className="mb-4 mt-1 text-sm text-muted">
          Only these CVs are used for this campaign; other campaigns keep their own selection.
        </p>
        <CampaignCvPicker
          workspaceId={active.workspaceId}
          campaign={c}
          cvs={cvs.map((cv) => ({
            id: cv.id,
            title: cv.title,
            ready: cv.currentVersion?.uploadStatus === 'uploaded',
            versionLabel: cv.currentVersion
              ? `v${cv.currentVersion.versionNumber} · ${cv.currentVersion.originalFilename}`
              : null,
          }))}
        />
      </Card>

      <Card>
        <h2 className="text-base font-semibold tracking-tight text-ink sm:text-lg">
          Target and preferences
        </h2>
        <p className="mb-4 mt-1 text-sm text-muted">Saved for this campaign only.</p>
        {c.permissions.canEdit ? (
          <CampaignForm
            workspaceId={active.workspaceId}
            campaign={c}
            canEnableAutomation={c.permissions.canSetAutomation}
          />
        ) : (
          <p className="text-sm text-muted">Restore the campaign to edit it.</p>
        )}
      </Card>

      <Card>
        <h2 className="text-base font-semibold tracking-tight text-ink sm:text-lg">
          Campaign context
        </h2>
        <p className="mb-4 mt-1 text-sm text-muted">
          Notes, preferences and constraints for this campaign. They are never shared with other
          campaigns.
        </p>
        <CampaignContextPanel
          workspaceId={active.workspaceId}
          campaign={c}
          context={bundle.context}
        />
      </Card>

      <Card>
        <h2 className="text-base font-semibold tracking-tight text-ink sm:text-lg">
          Campaign-only information
        </h2>
        <p className="mb-4 mt-1 text-sm text-muted">
          Facts that apply to this campaign only, for example a skill you want emphasised here. They
          are not added to your profile unless you choose “Add to profile”.
        </p>
        <CampaignFactsPanel
          workspaceId={active.workspaceId}
          campaign={c}
          facts={bundle.campaignFacts}
        />
      </Card>

      <Card>
        <h2 className="text-base font-semibold tracking-tight text-ink sm:text-lg">
          Profile information this campaign can use
        </h2>
        <p className="mt-1 text-sm text-muted">
          Information you added or verified in your{' '}
          <Link href={'/app/profile' as Route} className="font-semibold text-brand">
            professional profile
          </Link>
          . Unverified suggestions are never used, and portfolio information only once an owner or
          admin allows its reuse.
        </p>
        {bundle.identityFacts.length === 0 ? (
          <p className="mt-3 text-sm text-muted">No verified profile information yet.</p>
        ) : (
          <ul className="mt-3 flex flex-wrap gap-2">
            {bundle.identityFacts.map((f) => (
              <li key={f.id} className="rounded-full bg-slate-100 px-3 py-1 text-xs">
                <span className="text-muted">{CATEGORY_FORMS[f.category].label}: </span>
                {f.label}
              </li>
            ))}
          </ul>
        )}
        {bundle.portfolioProjects.length > 0 ? (
          <>
            <h3 className="mt-4 text-sm font-semibold">Portfolio projects (reuse allowed)</h3>
            <ul className="mt-2 flex flex-wrap gap-2">
              {bundle.portfolioProjects.map((p) => (
                <li key={p.id} className="rounded-full bg-brand-50 px-3 py-1 text-xs">
                  {p.name}
                </li>
              ))}
            </ul>
          </>
        ) : null}
      </Card>

      <Card>
        <h2 className="text-base font-semibold tracking-tight text-ink sm:text-lg">Lifecycle</h2>
        <p className="mb-4 mt-1 text-sm text-muted">
          Pause to stop work on this campaign for now. Archive to keep it read-only. Restored
          campaigns come back paused.
        </p>
        <CampaignLifecycle workspaceId={active.workspaceId} campaign={c} />
      </Card>
    </div>
  );
}
