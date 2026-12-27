import type { Metadata } from 'next';
import type { AgentExecutionView } from '@zuilt/agent';
import { ActivityFeed } from '@/components/activity';
import { PageHeader } from '@/components/ui';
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
      <PageHeader
        eyebrow={viewer.active.name}
        title="Activity"
        description="What your agent is working on, and what it has done. Visible only to you."
      />
      <ActivityFeed workspaceId={viewer.active.workspaceId} initial={executions} />
    </div>
  );
}
