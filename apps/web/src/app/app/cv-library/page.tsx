import type { Metadata } from 'next';
import type { CvView } from '@zuilt/identity';
import { CvList, CvUploadForm } from '@/components/cv-library';
import { Alert, ButtonLink, Card, CardHeader, Icon, PageHeader } from '@/components/ui';
import { backendData, type IdentityCapabilities } from '@/lib/server/backend';
import { requireAppViewer } from '@/lib/server/viewer';

export const metadata: Metadata = { title: 'CV Library' };
export const dynamic = 'force-dynamic';

/** CV Library (spec §4.6): upload, view, rename, describe, roles, versions, extraction. */
export default async function CvLibraryPage() {
  const viewer = await requireAppViewer('/app/cv-library');
  const { active } = viewer;
  const { cvs, capabilities } = await backendData<{
    cvs: CvView[];
    capabilities: IdentityCapabilities;
  }>(`/api/workspaces/${active.workspaceId}/cvs`);

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        eyebrow={active.name}
        title="CV Library"
        description={`${cvs.length} ${cvs.length === 1 ? 'CV' : 'CVs'} · every version is kept, and extracted facts stay suggestions until you review them.`}
        actions={
          <ButtonLink href="/app/profile" variant="secondary">
            <Icon name="user" className="h-4 w-4" />
            Professional profile
          </ButtonLink>
        }
      />
      {!capabilities.cvExtraction ? (
        <Alert tone="info">
          AI extraction is not configured on this deployment (no Gemini key). CVs are stored and
          their text is read, but no information is extracted from them. Nothing is ever guessed.
        </Alert>
      ) : null}
      <Card>
        <CardHeader
          title="Upload a CV"
          description="Files are stored privately in this workspace. Every upload is kept; a new version never replaces the original."
        />
        <CvUploadForm workspaceId={active.workspaceId} capabilities={capabilities} />
      </Card>
      <CvList cvs={cvs} workspaceId={active.workspaceId} capabilities={capabilities} />
    </div>
  );
}
