import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import { Badge, Brand, Card, PageShell } from '@/components/ui';
import { OnboardingCvUpload } from '@/components/onboarding-cv';
import { SkipCvButton } from '@/components/workspace-forms';
import { backendData, type IdentityCapabilities } from '@/lib/server/backend';
import { nextStepFor, requireSignedIn } from '@/lib/server/viewer';

export const metadata: Metadata = { title: 'Your CV' };
export const dynamic = 'force-dynamic';

/**
 * Onboarding CV step (spec §5 step 7): upload a CV now (stored in the CV Library of
 * the active workspace) or skip. Extraction runs only when it is configured.
 */
export default async function CvStep() {
  const viewer = await requireSignedIn('/onboarding/cv');
  if (viewer.account.needsWorkspace || !viewer.account.needsOnboarding || !viewer.active) {
    redirect(nextStepFor(viewer));
  }
  const { capabilities } = await backendData<{ capabilities: IdentityCapabilities }>(
    `/api/workspaces/${viewer.active.workspaceId}/cvs`,
  );

  return (
    <PageShell>
      <Brand />
      <Card>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <Badge tone="brand">Step 2 of 2</Badge>
          <p className="text-xs font-medium text-muted">Workspace: {viewer.active?.name}</p>
        </div>
        <h1 className="mt-3 text-2xl font-bold tracking-tight text-ink">Add your CV</h1>
        <p className="mt-3 text-sm leading-relaxed text-muted">
          ZUILT reads your CV to understand your experience and skills. It is stored privately in
          this workspace, and anything extracted from it stays a suggestion until you review it. You
          can also skip this and add a CV later from the CV Library.
        </p>
        <div className="mt-6 flex flex-col gap-4">
          <OnboardingCvUpload workspaceId={viewer.active.workspaceId} capabilities={capabilities} />
          <SkipCvButton />
        </div>
      </Card>
    </PageShell>
  );
}
