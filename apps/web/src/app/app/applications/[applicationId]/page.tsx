import type { Metadata, Route } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { AppError } from '@zuilt/errors';
import type { ApplicationDetail } from '@zuilt/applications';
import type { GmailIntegrationView } from '@zuilt/integrations/model';
import { uuidParam } from '@zuilt/workspaces/schemas';
import { ApplicationWorkspace, StageBadge } from '@/components/applications';
import { backendData } from '@/lib/server/backend';
import { requireAppViewer } from '@/lib/server/viewer';

export const metadata: Metadata = { title: 'Application' };
export const dynamic = 'force-dynamic';

type Props = { params: Promise<{ applicationId: string }> };

/** One application: CV, grounded drafts, approvals (sent from Gmail, M10), follow-ups, tracking and history. */
export default async function ApplicationPage({ params }: Props) {
  const { applicationId: raw } = await params;
  const parsed = uuidParam.safeParse(raw);
  if (!parsed.success) notFound();
  const viewer = await requireAppViewer(`/app/applications/${parsed.data}`);
  const { active } = viewer;
  let detail: ApplicationDetail;
  let gmail: GmailIntegrationView | null = null;
  try {
    const [d, g] = await Promise.all([
      backendData<ApplicationDetail>(
        `/api/workspaces/${active.workspaceId}/applications/${parsed.data}`,
      ),
      // The viewer's own Gmail connection; the page still works if this read fails.
      backendData<{ gmail: GmailIntegrationView }>(
        `/api/workspaces/${active.workspaceId}/integrations`,
      ).catch(() => null),
    ]);
    detail = d;
    gmail = g?.gmail ?? null;
  } catch (error) {
    if (error instanceof AppError && error.code === 'NOT_FOUND') notFound();
    throw error;
  }
  const o = detail.opportunity;

  return (
    <div className="flex flex-col gap-6">
      <div>
        <Link
          href={'/app/applications' as Route}
          className="inline-flex items-center gap-1 text-sm font-medium text-muted transition-colors hover:text-ink"
        >
          ← Applications
        </Link>
        <div className="mt-2 flex flex-wrap items-center gap-3">
          <h1 className="text-2xl font-bold tracking-tight text-ink sm:text-[1.75rem]">
            {o.title}
          </h1>
          <StageBadge stage={detail.application.stage} />
        </div>
        <p className="mt-1 text-sm text-muted">
          {o.company ?? 'Company not stated'}
          {o.location ? ` · ${o.location}` : ''} ·{' '}
          <Link
            href={`/app/campaigns/${detail.campaign.id}` as Route}
            className="font-semibold text-brand"
          >
            {detail.campaign.name}
          </Link>
        </p>
        <p className="mt-1 text-xs text-muted">
          Listing:{' '}
          <a
            href={o.applicationUrl}
            target="_blank"
            rel="noopener noreferrer nofollow"
            className="underline"
          >
            {o.sourceHost}
          </a>{' '}
          · {o.verification === 'verified' ? 'listing page read' : 'search result only'}
          {o.match ? ` · ${o.match.score}/100 rule-based estimate` : ''}
        </p>
      </div>
      <ApplicationWorkspace
        workspaceId={active.workspaceId}
        detail={detail}
        canChangeAutomation
        gmailStatus={gmail?.status ?? 'not_configured'}
      />
    </div>
  );
}
