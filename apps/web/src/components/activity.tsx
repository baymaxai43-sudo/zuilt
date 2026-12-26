'use client';

import type { Route } from 'next';
import Link from 'next/link';
import { useEffect, useState } from 'react';
import type { AgentExecutionStepView, AgentExecutionView } from '@zuilt/agent';
import { specialistLabel } from '@zuilt/agent/specialists';
import { api } from '@/lib/client/api';
import { Card } from './ui';

/**
 * Central-assistant activity (M7): the work plans the assistant made for this member and
 * how each specialist step is doing in the background. Refreshes itself while any work
 * is queued or running. Shows results only — never the specialists' internal reasoning.
 */

const POLL_MS = 4_000;

export const EXECUTION_STATUS_COPY: Record<AgentExecutionView['status'], string> = {
  queued: 'Queued',
  running: 'In progress',
  completed: 'Done',
  partially_completed: 'Done, with problems',
  failed: 'Could not finish',
  cancelled: 'Cancelled',
};

export const STEP_STATUS_COPY: Record<AgentExecutionStepView['status'], string> = {
  queued: 'Queued',
  running: 'Working',
  completed: 'Done',
  unavailable: 'Not available yet',
  failed: 'Could not finish',
  cancelled: 'Cancelled',
};

const STEP_TONE: Record<AgentExecutionStepView['status'], string> = {
  queued: 'bg-slate-300',
  running: 'bg-brand animate-pulse',
  completed: 'bg-emerald-500',
  unavailable: 'bg-slate-200',
  failed: 'bg-red-500',
  cancelled: 'bg-slate-300',
};

export const isOpen = (e: Pick<AgentExecutionView, 'status'>) =>
  e.status === 'queued' || e.status === 'running';

/** Queued for more than two minutes: most likely the background worker is not running. */
export function workerLooksIdle(e: AgentExecutionView, now = Date.now()): boolean {
  return e.status === 'queued' && now - new Date(e.createdAt).getTime() > 120_000;
}

export function ExecutionSteps({
  steps,
  compact = false,
}: {
  steps: AgentExecutionStepView[];
  compact?: boolean;
}) {
  return (
    <ol className={`flex flex-col ${compact ? 'gap-1' : 'gap-3 border-l border-slate-200 pl-4'}`}>
      {steps.map((step) => (
        <li key={step.id} className="flex gap-2">
          <span
            aria-hidden
            className={`mt-1.5 h-2 w-2 shrink-0 rounded-full ${STEP_TONE[step.status]}`}
          />
          <div className="min-w-0">
            <p className={`${compact ? 'text-xs' : 'text-sm'} font-semibold text-ink`}>
              {specialistLabel(step.specialist)} · {STEP_STATUS_COPY[step.status]}
            </p>
            <p className={`${compact ? 'text-xs' : 'text-sm'} break-words text-muted`}>
              {step.summary}
            </p>
          </div>
        </li>
      ))}
    </ol>
  );
}

export function ActivityFeed({
  workspaceId,
  initial,
}: {
  workspaceId: string;
  initial: AgentExecutionView[];
}) {
  const [executions, setExecutions] = useState(initial);
  const open = executions.some(isOpen);

  useEffect(() => {
    if (!open) return;
    const timer = setInterval(async () => {
      const res = await api<{ executions: AgentExecutionView[] }>(
        `/api/workspaces/${workspaceId}/agent/executions`,
      );
      if (res.ok) setExecutions(res.data.executions);
    }, POLL_MS);
    return () => clearInterval(timer);
  }, [open, workspaceId]);

  if (executions.length === 0) {
    return (
      <Card>
        <h2 className="text-lg font-semibold">No activity yet</h2>
        <p className="mt-2 text-sm text-muted">
          When you ask the assistant for something, the work it plans and its progress appear here.
        </p>
        <Link
          href={'/app/agent' as Route}
          className="mt-4 inline-flex text-sm font-semibold text-brand"
        >
          Open the assistant
        </Link>
      </Card>
    );
  }

  return (
    <div className="flex flex-col gap-4" aria-live="polite">
      {executions.map((execution) => (
        <Card key={execution.id}>
          <div className="flex flex-wrap items-start justify-between gap-2">
            <h2 className="min-w-0 break-words text-base font-semibold">{execution.objective}</h2>
            <span className="rounded-full bg-slate-100 px-2 py-0.5 text-xs font-semibold text-ink">
              {EXECUTION_STATUS_COPY[execution.status]}
            </span>
          </div>
          <p className="mt-1 text-xs text-muted">
            {new Date(execution.createdAt).toLocaleString()}
            {execution.campaign
              ? ` · Campaign: ${execution.campaign.name}`
              : ' · Profile and workspace'}
          </p>
          {workerLooksIdle(execution) ? (
            <p className="mt-2 text-xs text-muted">
              Still waiting to start. Background work runs when the ZUILT worker is running.
            </p>
          ) : null}
          <div className="mt-4">
            <ExecutionSteps steps={execution.steps} />
          </div>
          <Link
            href={`/app/agent/${execution.conversationId}` as Route}
            className="mt-4 inline-flex text-sm font-semibold text-brand"
          >
            View conversation
          </Link>
        </Card>
      ))}
    </div>
  );
}
