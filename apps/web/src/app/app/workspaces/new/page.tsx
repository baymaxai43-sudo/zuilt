import type { Metadata } from 'next';
import type { Route } from 'next';
import { Card } from '@/components/ui';
import { CreateWorkspaceForm } from '@/components/workspace-forms';
import { requireAppViewer } from '@/lib/server/viewer';

export const metadata: Metadata = { title: 'Create a workspace' };
export const dynamic = 'force-dynamic';

/** Create another workspace from inside the app (switcher action). */
export default async function NewWorkspacePage() {
  await requireAppViewer('/app/workspaces/new');
  return (
    <div className="mx-auto flex max-w-xl flex-col gap-6">
      <div>
        <h1 className="text-2xl font-bold tracking-tight text-ink">Create a workspace</h1>
        <p className="mt-1 text-sm text-muted">
          Workspaces keep profiles, CVs and campaigns separate. You will be its owner, and it
          becomes your current workspace.
        </p>
      </div>
      <Card>
        <CreateWorkspaceForm afterCreate={'/app' as Route} />
      </Card>
    </div>
  );
}
