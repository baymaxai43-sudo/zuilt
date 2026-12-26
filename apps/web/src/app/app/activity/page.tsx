import type { Metadata, Route } from 'next';
import Link from 'next/link';
import { listAgentExecutions } from '@zuilt/agent';
import { Card } from '@/components/ui';
import { defaultServices } from '@/lib/server/services';
import { toActor } from '@/lib/server/session';
import { requireAppViewer } from '@/lib/server/viewer';

export const metadata: Metadata = { title: 'Activity' };
export const dynamic = 'force-dynamic';

const LABELS: Record<string, string> = {
  context: 'Context', discovery: 'Discovery', research: 'Research', portfolio: 'Portfolio',
  cv_intelligence: 'CV intelligence', matching: 'Matching', application: 'Application',
  communication: 'Communication', follow_up: 'Follow-up',
};

export default async function ActivityPage() {
  const viewer = await requireAppViewer('/app/activity');
  const executions = await listAgentExecutions(
    defaultServices.sql(), toActor(viewer.user), viewer.active.workspaceId,
  );
  return (
    <div className="flex flex-col gap-6">
      <div>
        <h1 className="text-2xl font-bold tracking-tight sm:text-3xl">Activity</h1>
        <p className="mt-1 text-sm text-muted">Your agent work plans in {viewer.active.name}.</p>
      </div>
      {executions.length === 0 ? (
        <Card>
          <h2 className="text-lg font-semibold">No activity yet</h2>
          <p className="mt-2 text-sm text-muted">When you use the central assistant, its selected specialist steps will appear here.</p>
          <Link href={'/app/agent' as Route} className="mt-4 inline-flex text-sm font-semibold text-brand">Open the assistant</Link>
        </Card>
      ) : executions.map((execution) => (
        <Card key={execution.id}>
          <h2 className="text-lg font-semibold">{execution.objective}</h2>
          <p className="mt-1 text-xs text-muted">{new Date(execution.createdAt).toLocaleString()} · {execution.status}</p>
          <Link href={`/app/agent/${execution.conversationId}` as Route} className="mt-2 inline-flex text-sm font-semibold text-brand">View conversation</Link>
          <ol className="mt-4 flex flex-col gap-3 border-l border-slate-200 pl-4">
            {execution.steps.map((step) => (
              <li key={step.specialist}>
                <p className="text-sm font-semibold">{LABELS[step.specialist] ?? step.specialist} · {step.status}</p>
                <p className="text-sm text-muted">{step.summary}</p>
              </li>
            ))}
          </ol>
        </Card>
      ))}
    </div>
  );
}
