import type { Metadata } from 'next';
import type { AgentExecutionView } from '@zuilt/agent';
import { ActivityFeed } from '@/components/activity';
import { backendData } from '@/lib/server/backend';
import { requireAppViewer } from '@/lib/server/viewer';

export const metadata: Metadata = { title: 'Activity' };
export const dynamic = 'force-dynamic';

export default async function ActivityPage() {
  const viewer = await requireAppViewer('/app/activity');
  const { executions } = await backendData<{ executions: AgentExecutionView[] }>(
    `/api/workspaces/${viewer.active.workspaceId}/agent/executions`,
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
