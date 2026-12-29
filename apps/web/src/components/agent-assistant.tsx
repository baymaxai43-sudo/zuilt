'use client';

import type { Route } from 'next';
import Link from 'next/link';
import { useState } from 'react';
import { MEMORY_KIND_COPY } from '@zuilt/agent/model';
import type { ActionView, Briefing, MemoryView, RemovedClaim } from '@zuilt/agent';
import { api, type StreamEvent } from '@/lib/client/api';
import { Alert, Badge, Button, Icon, Spinner, cx, type BadgeTone } from './ui';

/**
 * Personal-assistant pieces of the chat: the opening briefing, live tool activity while a
 * reply streams, confirm cards for proposed actions (Ask first) and Autopilot results,
 * memory chips with Forget, and the note listing statements left out by grounding.
 */

// ---- Live reply state (pure; unit-tested) ------------------------------------------

export interface LiveTool {
  name: string;
  label: string;
  status: 'running' | 'done' | 'failed';
}

export interface LiveReply {
  userText: string;
  text: string;
  tools: LiveTool[];
  actions: ActionView[];
  memories: MemoryView[];
  done: boolean;
}

export const emptyLive = (userText: string): LiveReply => ({
  userText,
  text: '',
  tools: [],
  actions: [],
  memories: [],
  done: false,
});

/** Fold one server-sent event into the live reply. */
export function applyStreamEvent(live: LiveReply, e: StreamEvent): LiveReply {
  switch (e.event) {
    case 'delta':
      return { ...live, text: live.text + String(e.data.text ?? '') };
    case 'tool': {
      const tool = {
        name: String(e.data.name),
        label: String(e.data.label),
        status: e.data.status as LiveTool['status'],
      };
      const i = live.tools.findIndex((t) => t.name === tool.name && t.status === 'running');
      if (i >= 0 && tool.status !== 'running') {
        const tools = [...live.tools];
        tools[i] = tool;
        return { ...live, tools };
      }
      return { ...live, tools: [...live.tools, tool] };
    }
    case 'action': {
      const action = e.data.action as ActionView;
      return { ...live, actions: [...live.actions.filter((a) => a.id !== action.id), action] };
    }
    case 'memory':
      return { ...live, memories: [...live.memories, e.data.memory as MemoryView] };
    case 'done':
      return { ...live, text: String(e.data.content ?? live.text), done: true };
    default:
      return live;
  }
}

// ---- Briefing -----------------------------------------------------------------------

export function BriefingPanel({
  briefing,
  onPick,
  disabled,
}: {
  briefing: Briefing;
  onPick: (prompt: string) => void;
  disabled?: boolean;
}) {
  const all: { label: string; value: number; tone: BadgeTone }[] = [
    {
      label: 'waiting for your approval',
      value: briefing.pendingApprovals.length,
      tone: 'warning',
    },
    { label: 'due a follow-up', value: briefing.followUps.length, tone: 'brand' },
    { label: 'approved, not yet sent', value: briefing.readyToApply.length, tone: 'success' },
    { label: 'drafts to finish', value: briefing.draftsToFinish.length, tone: 'neutral' },
  ];
  const facts = all.filter((f) => f.value > 0);
  const active = briefing.campaigns.filter((c) => c.status === 'active');
  return (
    <section
      aria-label="Your briefing"
      className="mt-6 w-full max-w-2xl rounded-2xl border border-line bg-surface/60 p-4 text-left"
    >
      <p className="text-xs font-semibold uppercase tracking-wide text-muted">Your briefing</p>
      {facts.length > 0 ? (
        <ul className="mt-2 flex flex-wrap gap-2">
          {facts.map((f) => (
            <li key={f.label}>
              <Badge tone={f.tone}>
                <strong className="font-semibold">{f.value}</strong> {f.label}
              </Badge>
            </li>
          ))}
        </ul>
      ) : (
        <p className="mt-2 text-sm text-muted">Nothing is waiting on you right now.</p>
      )}
      {active.length > 0 ? (
        <p className="mt-2 text-xs text-muted">
          {active.length} active campaign{active.length === 1 ? '' : 's'}
          {active.some((c) => c.autopilot)
            ? ` · Autopilot on for ${active
                .filter((c) => c.autopilot)
                .map((c) => c.name)
                .join(', ')}`
            : ' · all on Ask first'}
        </p>
      ) : null}
      {briefing.nextSteps.length > 0 ? (
        <>
          <p className="mt-3 text-xs font-semibold text-ink">Suggested next steps</p>
          <ul aria-label="Suggested next steps" className="mt-1.5 flex flex-wrap gap-2">
            {briefing.nextSteps.map((s) => (
              <li key={s.label}>
                <button
                  type="button"
                  disabled={disabled}
                  onClick={() => onPick(s.prompt)}
                  className="inline-flex items-center gap-1.5 rounded-full border border-brand-200 bg-white px-3 py-1.5 text-xs font-semibold text-brand-700 transition hover:border-brand hover:bg-brand-50 disabled:cursor-not-allowed disabled:opacity-60"
                >
                  {s.label}
                  <Icon name="arrow-right" className="h-3.5 w-3.5" />
                </button>
              </li>
            ))}
          </ul>
        </>
      ) : null}
    </section>
  );
}

// ---- Tool activity ------------------------------------------------------------------

export function ToolActivity({ tools }: { tools: LiveTool[] }) {
  if (tools.length === 0) return null;
  return (
    <ul aria-label="What ZUILT is looking at" className="mb-2 flex flex-wrap gap-1.5">
      {tools.map((t, i) => (
        <li
          key={`${t.name}-${i}`}
          className={cx(
            'inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[11px] font-medium',
            t.status === 'failed' ? 'bg-red-50 text-red-700' : 'bg-surface text-muted',
          )}
        >
          {t.status === 'running' ? (
            <Spinner className="h-3 w-3" />
          ) : t.status === 'done' ? (
            <Icon name="check" className="h-3 w-3 text-emerald-600" />
          ) : null}
          {t.label}
          {t.status === 'failed' ? ' — unavailable' : ''}
        </li>
      ))}
    </ul>
  );
}

// ---- Confirm cards ------------------------------------------------------------------

export function actionStatus(a: ActionView): { label: string; tone: BadgeTone } {
  switch (a.status) {
    case 'proposed':
      return { label: 'Needs your OK', tone: 'warning' };
    case 'confirmed':
      return { label: 'Running', tone: 'info' };
    case 'succeeded':
      return a.authorization === 'autopilot'
        ? { label: 'Done on Autopilot', tone: 'brand' }
        : { label: 'Done', tone: 'success' };
    case 'failed':
      return { label: 'Didn’t go through', tone: 'danger' };
    case 'cancelled':
      return { label: 'Cancelled', tone: 'neutral' };
    case 'expired':
      return { label: 'Expired', tone: 'neutral' };
  }
}

export function ActionCard({
  action,
  workspaceId,
  onChanged,
}: {
  action: ActionView;
  workspaceId: string;
  onChanged: () => void;
}) {
  const [busy, setBusy] = useState<'confirm' | 'cancel' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [current, setCurrent] = useState(action);
  // A newer server view (after refresh) wins over the local one.
  const a = action.status !== 'proposed' || current.status === 'proposed' ? action : current;
  const status = actionStatus(a);

  async function act(kind: 'confirm' | 'cancel') {
    setBusy(kind);
    setError(null);
    const res = await api<{ action: ActionView }>(
      `/api/workspaces/${workspaceId}/agent/actions/${a.id}/${kind}`,
      { body: {} },
    );
    setBusy(null);
    if (!res.ok) {
      setError(res.error.message);
      onChanged();
      return;
    }
    setCurrent(res.data.action);
    onChanged();
  }

  return (
    <div
      data-action-card
      className={cx(
        'rounded-2xl border p-4',
        a.status === 'proposed' ? 'border-amber-200 bg-amber-50/40' : 'border-line bg-white',
      )}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-xs font-semibold text-muted">{a.label}</p>
        <Badge tone={status.tone}>{status.label}</Badge>
      </div>
      <p className="mt-1 text-sm font-medium text-ink">{a.summary}</p>
      {a.details.length > 0 ? (
        <ul className="mt-1.5 list-disc space-y-0.5 pl-5 text-xs text-muted">
          {a.details.map((d) => (
            <li key={d}>{d}</li>
          ))}
        </ul>
      ) : null}
      {a.outcome && a.status !== 'proposed' ? (
        <p className="mt-2 text-xs text-slate-700">{a.outcome}</p>
      ) : null}
      {a.status === 'succeeded' && a.authorization === 'autopilot' ? (
        <p className="mt-1 text-[11px] text-muted">
          This campaign is on Autopilot, so ZUILT did it without asking. It is recorded in the audit
          log.
        </p>
      ) : null}
      {error ? (
        <div className="mt-2">
          <Alert>{error}</Alert>
        </div>
      ) : null}
      <div className="mt-3 flex flex-wrap items-center gap-2">
        {a.status === 'proposed' ? (
          <>
            <Button size="sm" disabled={busy !== null} onClick={() => act('confirm')}>
              {busy === 'confirm' ? <Spinner className="h-3.5 w-3.5" /> : null}
              Confirm
            </Button>
            <Button
              size="sm"
              variant="ghost"
              disabled={busy !== null}
              onClick={() => act('cancel')}
            >
              Not now
            </Button>
          </>
        ) : null}
        {a.link && a.status === 'succeeded' ? (
          <Link href={a.link as Route} className="text-xs font-semibold text-brand">
            Open
          </Link>
        ) : null}
      </div>
    </div>
  );
}

// ---- Memory -------------------------------------------------------------------------

export function MemoryChip({
  id,
  memory,
  workspaceId,
  onChanged,
}: {
  id: string;
  /** Null when it has since been forgotten. */
  memory: MemoryView | null;
  workspaceId: string;
  onChanged: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!memory) {
    return (
      <p className="text-[11px] text-subtle" data-memory-chip>
        Forgotten
      </p>
    );
  }
  return (
    <div
      data-memory-chip
      className="flex flex-wrap items-center gap-2 rounded-xl border border-line bg-surface/70 px-3 py-2 text-xs"
    >
      <Icon name="sparkle" className="h-3.5 w-3.5 text-brand" />
      <span className="text-muted">Remembered · {MEMORY_KIND_COPY[memory.kind]}:</span>
      <span className="font-medium text-ink">{memory.body}</span>
      <button
        type="button"
        disabled={busy}
        onClick={async () => {
          setBusy(true);
          const res = await api(`/api/workspaces/${workspaceId}/agent/memories/${id}`, {
            method: 'DELETE',
          });
          setBusy(false);
          if (!res.ok) return setError(res.error.message);
          onChanged();
        }}
        className="ml-auto font-semibold text-brand hover:underline disabled:opacity-60"
      >
        Forget
      </button>
      {error ? <span className="w-full text-red-700">{error}</span> : null}
    </div>
  );
}

// ---- Grounding note -----------------------------------------------------------------

export function RemovedClaimsNote({ claims }: { claims: RemovedClaim[] }) {
  if (claims.length === 0) return null;
  return (
    <details className="mt-2 text-xs text-muted">
      <summary className="cursor-pointer select-none">
        Left out {claims.length} statement{claims.length === 1 ? '' : 's'} about you that ZUILT
        couldn’t verify against your information
      </summary>
      <ul className="mt-1 list-disc space-y-1 pl-5">
        {claims.map((c) => (
          <li key={c.text}>
            <span className="line-through">{c.text}</span>
            {c.unsupported.length ? ` (not in your information: ${c.unsupported.join(', ')})` : ''}
          </li>
        ))}
      </ul>
      <p className="mt-1">If it is true, add it to your profile and ZUILT can use it.</p>
    </details>
  );
}
