'use client';

import { useState } from 'react';
import type { ActionView } from '@zuilt/agent';
import { api, type StreamEvent } from '@/lib/client/api';
import { Button, Spinner, cx } from './ui';

/**
 * Pieces of the chat besides the messages: the reply being written (pure state, unit
 * tested) and the confirm card for an action the member must OK.
 */

// ---- Live reply state (pure; unit-tested) ------------------------------------------

export interface LiveReply {
  userText: string;
  /** The reply text so far. */
  text: string;
  /** One quiet line saying what the assistant is doing, shown until text arrives. */
  status: string | null;
  actions: ActionView[];
  /** The server stored the member's message (the turn really started). */
  started: boolean;
  done: boolean;
}

export const emptyLive = (userText: string): LiveReply => ({
  userText,
  text: '',
  status: 'Sending…',
  actions: [],
  started: false,
  done: false,
});

/** Fold one server-sent event into the live reply. Unknown events change nothing. */
export function applyStreamEvent(live: LiveReply, e: StreamEvent): LiveReply {
  switch (e.event) {
    case 'start':
      return { ...live, started: true };
    case 'status':
      return { ...live, status: String(e.data.text ?? '') || live.status };
    case 'delta':
      return { ...live, text: live.text + String(e.data.text ?? '') };
    case 'action': {
      const action = e.data.action as ActionView;
      return { ...live, actions: [...live.actions.filter((a) => a.id !== action.id), action] };
    }
    case 'done':
      return { ...live, text: String(e.data.content ?? live.text), status: null, done: true };
    default:
      return live;
  }
}

// ---- Confirm cards ------------------------------------------------------------------

/** One short line for an action that is no longer waiting. */
export function actionLine(a: ActionView): string {
  switch (a.status) {
    case 'proposed':
      return a.summary;
    case 'confirmed':
      return `Working on it: ${a.summary}`;
    case 'succeeded':
      return a.outcome ?? `Done: ${a.summary}`;
    case 'failed':
      return a.outcome ?? `Didn’t go through: ${a.summary}`;
    case 'cancelled':
      return `Skipped: ${a.summary}`;
    case 'expired':
      return `Expired: ${a.summary}`;
  }
}

/**
 * An action waiting for the member's OK: what it will do, Confirm and Not now. After it
 * runs it shrinks to one line. Confirm shows progress right away; the chat reloads the
 * thread from the API afterwards (never the whole page).
 */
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
  // A newer server view (after a reload) wins over the local one.
  const a = action.status !== 'proposed' || current.status === 'proposed' ? action : current;

  async function act(kind: 'confirm' | 'cancel') {
    setBusy(kind);
    setError(null);
    const res = await api<{ action: ActionView }>(
      `/api/workspaces/${workspaceId}/agent/actions/${a.id}/${kind}`,
      { body: {} },
    );
    setBusy(null);
    if (res.ok) setCurrent(res.data.action);
    else setError(res.error.message);
    onChanged();
  }

  if (a.status !== 'proposed') {
    return (
      <p
        data-action-card
        data-status={a.status}
        className={cx(
          'w-fit max-w-full rounded-2xl bg-white/70 px-3 py-1.5 text-sm',
          a.status === 'failed' ? 'text-red-700' : 'text-muted',
        )}
      >
        {actionLine(a)}
      </p>
    );
  }
  return (
    <div data-action-card data-status={a.status} className="approval-card">
      <p className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-[0.12em] text-muted">
        <span aria-hidden className="h-1.5 w-1.5 rounded-full bg-amber-500" />
        Needs your OK
      </p>
      <p className="mt-1 break-words text-[15px] font-semibold text-ink">{a.summary}</p>
      {a.details.length > 0 ? (
        <ul className="mt-2 list-disc space-y-0.5 pl-5 text-sm text-muted">
          {a.details.map((d, i) => (
            <li key={`${i}-${d}`}>{d}</li>
          ))}
        </ul>
      ) : null}
      {error ? (
        <p role="alert" className="mt-2 text-xs text-red-700">
          {error}
        </p>
      ) : null}
      <div className="mt-4 flex flex-wrap items-center gap-2">
        <Button size="sm" disabled={busy !== null} onClick={() => act('confirm')}>
          {busy === 'confirm' ? <Spinner className="h-3.5 w-3.5" /> : null}
          {busy === 'confirm' ? 'Working…' : 'Confirm'}
        </Button>
        <Button size="sm" variant="ghost" disabled={busy !== null} onClick={() => act('cancel')}>
          Not now
        </Button>
      </div>
    </div>
  );
}
