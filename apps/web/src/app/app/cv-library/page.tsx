import type { Metadata } from 'next';
import Link from 'next/link';
import { listCvs } from '@zuilt/identity';
import { CvList, CvUploadForm } from '@/components/cv-library';
import { Alert, Card } from '@/components/ui';
import { defaultServices, identityCapabilities } from '@/lib/server/services';
import { toActor } from '@/lib/server/session';
import { requireAppViewer } from '@/lib/server/viewer';

export const metadata: Metadata = { title: 'CV Library' };
export const dynamic = 'force-dynamic';

/** CV Library (spec §4.6): upload, view, rename, describe, roles, versions, extraction. */
export default async function CvLibraryPage() {
  const viewer = await requireAppViewer('/app/cv-library');
  const { active } = viewer;
  const capabilities = identityCapabilities(defaultServices.env());
  const cvs = await listCvs(defaultServices.sql(), toActor(viewer.user), active.workspaceId);

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h1 className="text-2xl font-bold tracking-tight sm:text-3xl">CV Library</h1>
          <p className="mt-1 text-sm text-muted">
            {active.name} · {cvs.length} {cvs.length === 1 ? 'CV' : 'CVs'}
          </p>
        </div>
        <Link href="/app/profile" className="text-sm font-semibold text-brand">
          Professional profile →
        </Link>
      </div>
      {!capabilities.cvExtraction ? (
        <Alert tone="info">
          AI extraction is not configured on this deployment (no Gemini key). CVs are stored and
          their text is read, but no information is extracted from them. Nothing is ever guessed.
        </Alert>
      ) : null}
      <Card>
        <h2 className="text-lg font-semibold">Upload a CV</h2>
        <p className="mb-4 mt-1 text-sm text-muted">
          Files are stored privately in this workspace. Every upload is kept; a new version never
          replaces the original.
        </p>
        <CvUploadForm workspaceId={active.workspaceId} capabilities={capabilities} />
      </Card>
      <CvList cvs={cvs} workspaceId={active.workspaceId} capabilities={capabilities} />
    </div>
  );
}
