'use client';

import { useEffect, useState } from 'react';
import { api } from '@/lib/client/api';
import { Button, Spinner, cx } from './ui';

/**
 * Phase 5: with manual approval on (Workspace Settings → Emails), each email ZUILT writes waits
 * in the chat as a card: the draft, then Approve / Edit / Not now. Approve uses the M9 approval
 * (the M10 queue sends it once from the member's Gmail); Edit saves a new draft version (which
 * closes the old approval) and asks again for the edited text; Not now cancels the approval.
 */

export interface OutreachCardItem {
  applicationId: string | null;
  approvalId: string | null;
  title: string;
  company: string | null;
  kind: 'job' | 'gig' | 'business';
  to: string;
  status: string;
}

/** The outreach items of a chat message that wait for the member's approval (pure). */
export function pendingOutreachItems(payload: Record<string, unknown>): OutreachCardItem[] {
  const outreach = payload.outreach as { items?: unknown } | undefined;
  if (!outreach || !Array.isArray(outreach.items)) return [];
  return (outreach.items as OutreachCardItem[]).filter(
    (i) =>
      i &&
      typeof i === 'object' &&
      i.status === 'awaiting_approval' &&
      typeof i.approvalId === 'string' &&
      typeof i.applicationId === 'string' &&
      typeof i.to === 'string',
  );
}

export type DraftCardState =
  'loading' | 'pending' | 'approved' | 'rejected' | 'cancelled' | 'superseded' | 'unavailable';

/** One line for a card that no longer waits (pure). */
export function draftCardLine(
  state: DraftCardState,
  item: Pick<OutreachCardItem, 'to' | 'company'>,
) {
  const who = item.company ? `${item.company} (${item.to})` : item.to;
  switch (state) {
    case 'approved':
      return `Approved — sending to ${who} from your Gmail.`;
    case 'cancelled':
    case 'rejected':
      return `Not sent: the email to ${who}.`;
    case 'superseded':
      return `Replaced by an edited email to ${who}.`;
    case 'unavailable':
      return `The email to ${who} could not be loaded.`;
    default:
      return '';
  }
}

/** "Subject: …" first line → subject + body (pure). */
export function splitDraft(text: string): { subject: string | null; body: string } {
  const m = /^Subject:\s*(.*)\n+/i.exec(text);
  return m
    ? { subject: m[1]!.trim() || null, body: text.slice(m[0].length) }
    : { subject: null, body: text };
}

interface DetailResponse {
  documents: { kind: string; body: string }[];
  approvals: { id: string; status: string; actionType: string }[];
}

export function EmailDraftCard({
  workspaceId,
  item,
  onChanged,
}: {
  workspaceId: string;
  item: OutreachCardItem;
  onChanged?: () => void;
}) {
  const [state, setState] = useState<DraftCardState>('loading');
  const [approvalId, setApprovalId] = useState(item.approvalId);
  const [text, setText] = useState('');
  const [editing, setEditing] = useState(false);
  const [edit, setEdit] = useState('');
  const [busy, setBusy] = useState<'approve' | 'cancel' | 'save' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const ws = `/api/workspaces/${workspaceId}`;
  const app = `${ws}/applications/${item.applicationId}`;

  useEffect(() => {
    let live = true;
    void api<DetailResponse>(app, { method: 'GET' }).then((res) => {
      if (!live) return;
      if (!res.ok) return setState('unavailable');
      const draft = res.data.documents.find((d) => d.kind === 'outreach_message');
      const approval = res.data.approvals.find((a) => a.id === item.approvalId);
      setText(draft?.body ?? '');
      setState((approval?.status as DraftCardState | undefined) ?? 'unavailable');
    });
    return () => {
      live = false;
    };
  }, [app, item.approvalId]);

  async function decide(id: string, kind: 'approve' | 'cancel') {
    const res =
      kind === 'approve'
        ? await api(`${ws}/approvals/${id}/decision`, { body: { decision: 'approve' } })
        : await api(`${ws}/approvals/${id}/cancel`, { body: {} });
    if (!res.ok) {
      setError(res.error.message);
      return false;
    }
    setState(kind === 'approve' ? 'approved' : 'cancelled');
    return true;
  }

  async function act(kind: 'approve' | 'cancel') {
    if (!approvalId) return;
    setBusy(kind);
    setError(null);
    await decide(approvalId, kind);
    setBusy(null);
    onChanged?.();
  }

  async function saveAndApprove() {
    setBusy('save');
    setError(null);
    const saved = await api(`${app}/documents`, {
      body: { kind: 'outreach_message', text: edit },
    });
    if (!saved.ok) {
      setBusy(null);
      return setError(saved.error.message);
    }
    const asked = await api<{ approval: { id: string; status: string } }>(`${app}/approvals`, {
      body: { actionType: 'send_email', destination: item.to },
    });
    if (!asked.ok) {
      setBusy(null);
      return setError(asked.error.message);
    }
    setText(edit);
    setApprovalId(asked.data.approval.id);
    setEditing(false);
    if (asked.data.approval.status === 'approved') setState('approved');
    else await decide(asked.data.approval.id, 'approve');
    setBusy(null);
    onChanged?.();
  }

  if (state === 'loading') {
    return (
      <p className="flex w-fit items-center gap-2 rounded-full bg-white/70 px-3 py-1.5 text-sm text-muted">
        <Spinner className="h-3.5 w-3.5" /> Loading the email to {item.to}…
      </p>
    );
  }
  if (state !== 'pending') {
    return (
      <p
        data-email-card
        data-status={state}
        className={cx(
          'w-fit max-w-full rounded-full bg-white/70 px-3 py-1.5 text-sm',
          state === 'unavailable' ? 'text-red-700' : 'text-muted',
        )}
      >
        {draftCardLine(state, item)}
      </p>
    );
  }
  const { subject, body } = splitDraft(text);
  return (
    <div
      data-email-card
      data-status="pending"
      className="approval-card"
    >
      <p className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-[0.12em] text-muted">
        <span aria-hidden className="h-1.5 w-1.5 rounded-full bg-amber-500" />
        Email for approval
      </p>
      <p className="mt-1 break-words text-[15px] font-semibold text-ink">
        {item.company ?? item.title} <span className="font-normal text-muted">· {item.to}</span>
      </p>
      {editing ? (
        <textarea
          aria-label="Edit the email"
          value={edit}
          onChange={(e) => setEdit(e.target.value)}
          rows={10}
          className="mt-3 w-full rounded-2xl border border-black/10 bg-white p-3 text-sm leading-relaxed text-ink outline-none focus-visible:ring-2 focus-visible:ring-ink/20"
        />
      ) : (
        <div className="mt-3 max-h-64 overflow-auto rounded-2xl bg-slate-50 p-3.5 text-sm leading-relaxed text-ink ring-1 ring-black/5">
          {subject ? <p className="mb-2 font-medium">Subject: {subject}</p> : null}
          <p className="whitespace-pre-wrap break-words">{body}</p>
        </div>
      )}
      {error ? (
        <p role="alert" className="mt-2 text-xs text-red-700">
          {error}
        </p>
      ) : null}
      <div className="mt-4 flex flex-wrap items-center gap-2">
        {editing ? (
          <>
            <Button size="sm" disabled={busy !== null || !edit.trim()} onClick={saveAndApprove}>
              {busy === 'save' ? <Spinner className="h-3.5 w-3.5" /> : null}
              {busy === 'save' ? 'Saving…' : 'Save and approve'}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              disabled={busy !== null}
              onClick={() => setEditing(false)}
            >
              Cancel
            </Button>
          </>
        ) : (
          <>
            <Button size="sm" disabled={busy !== null} onClick={() => act('approve')}>
              {busy === 'approve' ? <Spinner className="h-3.5 w-3.5" /> : null}
              {busy === 'approve' ? 'Approving…' : 'Approve'}
            </Button>
            <Button
              size="sm"
              variant="secondary"
              disabled={busy !== null}
              onClick={() => {
                setEdit(text);
                setEditing(true);
              }}
            >
              Edit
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
        )}
      </div>
    </div>
  );
}
