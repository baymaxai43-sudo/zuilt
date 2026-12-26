import type { Metadata } from 'next';
import { listAgentExecutions } from '@zuilt/agent';
import { ActivityFeed } from '@/components/activity';
import { defaultServices } from '@/lib/server/services';
import { toActor } from '@/lib/server/session';
import { requireAppViewer } from '@/lib/server/viewer';

export const metadata: Metadata = { title: 'Activity' };
export const dynamic = 'force-dynamic';

export default async function ActivityPage() {
  const viewer = await requireAppViewer('/app/activity');
  const executions = await listAgentExecutions(
    defaultServices.sql(),
    toActor(viewer.user),
    viewer.active.workspaceId,
  );
  return (
    <div className="flex flex-col gap-6">
      <div>
        <h1 className="text-2xl font-bold tracking-tight sm:text-3xl">Activity</h1>
        <p className="mt-1 text-sm text-muted">
          What the assistant is working on for you in {viewer.active.name} · visible only to you
        </p>
      </div>
      <ActivityFeed workspaceId={viewer.active.workspaceId} initial={executions} />
    </div>
  );
}
