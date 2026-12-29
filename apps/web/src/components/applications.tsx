'use client';

import type { Route } from 'next';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import type {
  ApplicationDetail,
  ApprovalView,
  DocumentContent,
  DocumentView,
  FollowUpView,
  Segment,
} from '@zuilt/applications';
import {
  ACTION_COPY,
  ACTION_DOCUMENTS,
  APPROVAL_STATUS_COPY,
  AUTHORIZATION_COPY,
  DECISION_REASON_COPY,
  DOCUMENT_KIND_COPY,
  DOCUMENT_KINDS,
  canDraft,
  executionNotice,
  isClosed,
  isPreparing,
  MESSAGE_CHANNELS,
  nextStages,
  STAGE_COPY,
  type DocumentKind,
  type MessageChannel,
} from '@zuilt/applications/model';
import {
  AUTOMATION_MODE_COPY,
  EXTERNAL_ACTION_TYPES,
  isAutopilot,
  type AutomationMode,
  type ExternalActionType,
} from '@zuilt/campaigns/model';
import {
  EXECUTION_COPY,
  executionExplanation,
  type IntegrationStatus,
} from '@zuilt/integrations/model';
import { api } from '@/lib/client/api';
import {
  Alert,
  Badge,
  Button,
  Card,
  CardHeader,
  cx,
  Field,
  SelectField,
  TextAreaField,
  type BadgeTone,
} from './ui';

/**
 * Application workspace (spec §9 "Application preparation", §11 approvals, M9). Drafts
 * are written only from information the user provided or verified, and every statement
 * shows what it rests on; anything that could not be traced is listed as removed.
 * Approved emails are sent by ZUILT with the requester's Gmail (M10), once and exactly as
 * approved; the approval card shows where each one stands.
 */

const when = (iso: string) =>
  new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });

const GROUNDING_BADGE: Record<DocumentView['groundingStatus'], { label: string; tone: BadgeTone }> =
  {
    grounded: { label: 'Every statement traced to your information', tone: 'success' },
    needs_review: { label: 'Some statements removed — review', tone: 'warning' },
    user_edited: { label: 'Edited by you', tone: 'info' },
  };

const APPROVAL_TONE: Record<ApprovalView['status'], BadgeTone> = {
  pending: 'warning',
  approved: 'success',
  rejected: 'danger',
  superseded: 'neutral',
  cancelled: 'neutral',
};

const REMOVAL_COPY: Record<string, (v?: string) => string> = {
  unknown_reference: () => 'cited information that does not exist',
  unsupported_number: (v) => `the number “${v}” is not in your information`,
  unsupported_skill: (v) => `“${v}” is not in your information`,
  unsupported_name: (v) => `“${v}” is not in your information`,
  uncited_claim: () => 'a claim about your experience with no supporting information',
  empty: () => 'empty',
};

export function StageBadge({ stage }: { stage: keyof typeof STAGE_COPY }) {
  const s = STAGE_COPY[stage];
  return (
    <Badge tone={s.tone} dot>
      {s.label}
    </Badge>
  );
}

/** Autopilot status for a campaign, with a one-click switch back to asking first. */
export function AutopilotBanner({
  workspaceId,
  campaignId,
  mode,
  canChange,
}: {
  workspaceId: string;
  campaignId: string;
  mode: AutomationMode;
  canChange: boolean;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!isAutopilot(mode)) {
    return (
      <p className="flex items-center gap-2 text-sm text-muted">
        <Badge tone="neutral">Ask first</Badge>
        Every external action waits for your approval.
      </p>
    );
  }
  async function askFirst() {
    setBusy(true);
    setError(null);
    const res = await api(`/api/workspaces/${workspaceId}/campaigns/${campaignId}/automation`, {
      method: 'PUT',
      body: { mode: 'approval_required' },
    });
    setBusy(false);
    if (!res.ok) setError(res.error.message);
    else router.refresh();
  }
  return (
    <div className="flex flex-col gap-3 rounded-control border border-violet-200 bg-violet-50/70 px-4 py-3 text-sm sm:flex-row sm:items-center sm:justify-between">
      <div>
        <p className="font-semibold text-violet-900">
          {AUTOMATION_MODE_COPY[mode].label} is on for this campaign
        </p>
        <p className="text-violet-900/80">
          {mode === 'full'
            ? 'Approvals are granted automatically without asking you.'
            : 'Approvals inside your limits are granted automatically; the rest wait for you.'}{' '}
          Every automatic approval is written to the audit log.
        </p>
        {error ? <p className="mt-1 text-red-700">{error}</p> : null}
      </div>
      {canChange ? (
        <Button variant="secondary" size="sm" disabled={busy} onClick={() => void askFirst()}>
          Switch to ask first
        </Button>
      ) : null}
    </div>
  );
}

function SegmentText({
  segments,
  refLabels,
}: {
  segments: Segment[];
  refLabels: Map<string, string>;
}) {
  return (
    <>
      {segments.map((s, i) => (
        <span key={i} className="group">
          {s.text}
          {s.refs.length ? (
            <sup
              className="ml-0.5 cursor-help text-[10px] font-semibold text-brand"
              title={s.refs.map((r) => refLabels.get(r) ?? r).join(' · ')}
            >
              [{s.refs.join(', ')}]
            </sup>
          ) : null}{' '}
        </span>
      ))}
    </>
  );
}

function DocumentBody({ doc }: { doc: DocumentView }) {
  const refLabels = new Map(doc.grounding.sources.map((s) => [s.ref, s.label]));
  const c: DocumentContent = doc.content;
  if (c.format === 'text') {
    return <div className="whitespace-pre-wrap text-sm leading-relaxed text-ink">{c.text}</div>;
  }
  if (c.kind === 'cv_tailoring') {
    return (
      <div className="flex flex-col gap-4 text-sm leading-relaxed">
        {c.summary.length ? (
          <div>
            <h4 className="font-semibold">Tailored summary</h4>
            <p className="mt-1">
              <SegmentText segments={c.summary} refLabels={refLabels} />
            </p>
          </div>
        ) : null}
        {c.highlights.length ? (
          <div>
            <h4 className="font-semibold">Put these first</h4>
            <ul className="ml-4 mt-1 list-disc">
              {c.highlights.map((h) => (
                <li key={h.ref}>
                  <span className="font-medium">{h.label}</span>
                  {h.reason ? <span className="text-muted"> — {h.reason}</span> : null}
                </li>
              ))}
            </ul>
          </div>
        ) : null}
        {c.skills.length ? (
          <div>
            <h4 className="font-semibold">Skills to emphasise</h4>
            <div className="mt-1 flex flex-wrap gap-1.5">
              {c.skills.map((s) => (
                <Badge key={s} tone="brand">
                  {s}
                </Badge>
              ))}
            </div>
          </div>
        ) : null}
        {c.gaps.length ? (
          <div>
            <h4 className="font-semibold">Not in your information (gaps against this listing)</h4>
            <ul className="ml-4 mt-1 list-disc text-muted">
              {c.gaps.map((g) => (
                <li key={g}>{g}</li>
              ))}
            </ul>
          </div>
        ) : null}
        {c.recommendations.length ? (
          <div>
            <h4 className="font-semibold">Suggested improvements</h4>
            <ul className="ml-4 mt-1 list-disc">
              {c.recommendations.map((r) => (
                <li key={r}>{r}</li>
              ))}
            </ul>
          </div>
        ) : null}
      </div>
    );
  }
  if (c.kind === 'answers') {
    return (
      <dl className="flex flex-col gap-3 text-sm leading-relaxed">
        {c.items.map((item, i) => (
          <div key={i}>
            <dt className="font-semibold">{item.question}</dt>
            <dd className={item.status === 'answered' ? '' : 'text-amber-800'}>
              {item.status === 'answered' ? (
                <SegmentText segments={item.answer} refLabels={refLabels} />
              ) : (
                'Needs your input — your information does not answer this.'
              )}
            </dd>
          </div>
        ))}
      </dl>
    );
  }
  return (
    <div className="flex flex-col gap-3 text-sm leading-relaxed">
      {'subject' in c && c.subject ? (
        <p>
          <span className="text-muted">Subject:</span> {c.subject}
        </p>
      ) : null}
      <p>{c.greeting}</p>
      {c.paragraphs.map((p, i) => (
        <p key={i}>
          <SegmentText segments={[p]} refLabels={refLabels} />
        </p>
      ))}
      <p className="whitespace-pre-line">{[c.closing, c.signature].filter(Boolean).join('\n')}</p>
    </div>
  );
}

function GroundingReport({ doc }: { doc: DocumentView }) {
  const g = doc.grounding;
  return (
    <div className="flex flex-col gap-2 text-sm">
      {g.warnings.map((w) => (
        <Alert key={w} tone="warning">
          {w}
        </Alert>
      ))}
      {g.sources.length ? (
        <details>
          <summary className="cursor-pointer font-medium">
            Based on {g.sources.length} of your records
          </summary>
          <ul className="ml-4 mt-1 list-disc text-muted">
            {g.sources.map((s) => (
              <li key={s.ref}>
                <span className="font-mono text-xs">{s.ref}</span> {s.label}
              </li>
            ))}
          </ul>
        </details>
      ) : null}
      {g.removed.length ? (
        <details open>
          <summary className="cursor-pointer font-medium text-amber-800">
            Removed {g.removed.length} statement{g.removed.length === 1 ? '' : 's'} that could not
            be traced to your information
          </summary>
          <ul className="mt-1 flex flex-col gap-1.5">
            {g.removed.map((r, i) => (
              <li key={i} className="rounded-lg bg-amber-50 px-3 py-2">
                <p className="text-ink line-through decoration-amber-500/60">{r.text}</p>
                <p className="text-xs text-amber-900">
                  {r.reasons
                    .map((x) => (REMOVAL_COPY[x.code] ?? (() => x.code))(x.value))
                    .join('; ')}
                </p>
              </li>
            ))}
          </ul>
          <p className="mt-1 text-xs text-muted">
            If any of this is true, add it to your profile and write the draft again.
          </p>
        </details>
      ) : null}
    </div>
  );
}

function DraftPanel({
  workspaceId,
  detail,
  kind,
  onChanged,
}: {
  workspaceId: string;
  detail: ApplicationDetail;
  kind: DocumentKind;
  onChanged: () => void;
}) {
  const doc = detail.documents.find((d) => d.kind === kind) ?? null;
  const editable = canDraft(detail.application.stage, kind);
  const base = `/api/workspaces/${workspaceId}/applications/${detail.application.id}/documents`;
  const message = kind === 'outreach_message' || kind === 'follow_up_message';
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState('');
  const [instructions, setInstructions] = useState('');
  const [questions, setQuestions] = useState('');
  const [channel, setChannel] = useState<MessageChannel>('email');
  const [recipient, setRecipient] = useState('');
  const versions = detail.versions.filter((v) => v.kind === kind);

  async function generate() {
    setBusy(true);
    setError(null);
    const body: Record<string, unknown> = { kind };
    if (instructions.trim()) body.instructions = instructions.trim();
    if (kind === 'answers') {
      body.questions = questions
        .split('\n')
        .map((q) => q.trim())
        .filter(Boolean);
    }
    if (message) {
      body.channel = channel;
      if (recipient.trim()) body.recipientName = recipient.trim();
    }
    const res = await api(`${base}/generate`, { body });
    setBusy(false);
    if (!res.ok) setError(res.error.message);
    else onChanged();
  }

  async function save() {
    setBusy(true);
    setError(null);
    const res = await api(base, { body: { kind, text } });
    setBusy(false);
    if (!res.ok) setError(res.error.message);
    else {
      setEditing(false);
      onChanged();
    }
  }

  return (
    <div className="flex flex-col gap-4">
      <p className="text-sm text-muted">{DOCUMENT_KIND_COPY[kind].description}</p>
      {error ? <Alert>{error}</Alert> : null}
      {doc ? (
        <div className="rounded-xl border border-line p-4">
          <div className="mb-3 flex flex-wrap items-center gap-2 text-xs text-muted">
            <Badge tone={GROUNDING_BADGE[doc.groundingStatus].tone}>
              {GROUNDING_BADGE[doc.groundingStatus].label}
            </Badge>
            <span>
              Version {doc.version} · {doc.generatedBy === 'ai' ? 'written with AI' : 'your edit'} ·{' '}
              {when(doc.createdAt)}
            </span>
            {versions.length > 1 ? <span>· {versions.length} versions</span> : null}
          </div>
          {editing ? (
            <TextAreaField
              id={`edit-${kind}`}
              label="Your version"
              value={text}
              rows={14}
              onChange={(e) => setText(e.target.value)}
              hint="Saved exactly as you write it. Approvals cover the exact text, so saving a new version replaces open approvals for it."
            />
          ) : (
            <DocumentBody doc={doc} />
          )}
          <div className="mt-4">
            <GroundingReport doc={doc} />
          </div>
        </div>
      ) : (
        <p className="rounded-xl border border-dashed border-line-strong px-4 py-6 text-center text-sm text-muted">
          No {DOCUMENT_KIND_COPY[kind].label.toLowerCase()} yet.
        </p>
      )}
      {editable ? (
        editing ? (
          <div className="flex gap-2">
            <Button disabled={busy || !text.trim()} onClick={() => void save()}>
              Save my version
            </Button>
            <Button variant="ghost" onClick={() => setEditing(false)}>
              Cancel
            </Button>
          </div>
        ) : (
          <div className="flex flex-col gap-3 rounded-xl bg-surface p-4">
            {kind === 'answers' ? (
              <TextAreaField
                id="questions"
                label="Application questions (one per line)"
                value={questions}
                rows={4}
                onChange={(e) => setQuestions(e.target.value)}
              />
            ) : null}
            {message ? (
              <div className="grid gap-3 sm:grid-cols-2">
                <SelectField
                  id={`channel-${kind}`}
                  label="Channel"
                  value={channel}
                  onChange={(e) => setChannel(e.target.value as MessageChannel)}
                >
                  {MESSAGE_CHANNELS.map((c) => (
                    <option key={c} value={c}>
                      {c === 'linkedin' ? 'LinkedIn' : c === 'email' ? 'Email' : 'Other'}
                    </option>
                  ))}
                </SelectField>
                <Field
                  id={`recipient-${kind}`}
                  label="Recipient’s name (optional)"
                  value={recipient}
                  maxLength={120}
                  onChange={(e) => setRecipient(e.target.value)}
                  hint="Only a name you know. ZUILT never guesses one."
                />
              </div>
            ) : null}
            <Field
              id={`note-${kind}`}
              label="Note for this draft (optional)"
              value={instructions}
              maxLength={1000}
              onChange={(e) => setInstructions(e.target.value)}
              hint="Tone or focus. It cannot add facts about you."
            />
            <div className="flex flex-wrap gap-2">
              <Button
                disabled={busy || !detail.capabilities.aiConfigured}
                onClick={() => void generate()}
              >
                {busy ? 'Writing…' : doc ? 'Write a new version with AI' : 'Write with AI'}
              </Button>
              <Button
                variant="secondary"
                onClick={() => {
                  setText(doc?.body ?? '');
                  setEditing(true);
                }}
              >
                {doc ? 'Edit' : 'Write it myself'}
              </Button>
            </div>
            {!detail.capabilities.aiConfigured ? (
              <p className="text-xs text-muted">
                AI drafting is not configured on this deployment yet; you can still write drafts
                yourself.
              </p>
            ) : null}
          </div>
        )
      ) : null}
    </div>
  );
}

const EXECUTION_TONE: Record<string, BadgeTone> = {
  neutral: 'neutral',
  brand: 'brand',
  success: 'success',
  warning: 'warning',
  danger: 'danger',
};

/** Where an approved action stands: queued, waiting for Gmail, sent, or why it was not. */
function ExecutionLine({ approval }: { approval: ApprovalView }) {
  const x = approval.execution;
  if (!x) {
    return (
      <p className="mt-2 text-xs text-muted">
        {approval.executionStatus === 'not_started'
          ? 'ZUILT does not carry out this kind of action itself: do it yourself, then mark the application.'
          : null}
      </p>
    );
  }
  const copy = EXECUTION_COPY[x.status];
  const explanation = executionExplanation(x.status, x.reason);
  const scheduled =
    x.status === 'queued' && new Date(x.scheduledFor).getTime() > Date.now() + 60_000;
  return (
    <div className="mt-2 flex flex-col gap-1 text-xs">
      <div className="flex flex-wrap items-center gap-2">
        <Badge tone={EXECUTION_TONE[copy.tone] ?? 'neutral'}>
          {scheduled ? `Scheduled for ${when(x.scheduledFor)}` : copy.label}
        </Badge>
        {x.finishedAt && x.status === 'sent' ? (
          <span className="text-muted">{when(x.finishedAt)}</span>
        ) : null}
      </div>
      {explanation ? <p className="text-muted">{explanation}</p> : null}
      {x.status === 'waiting_for_connection' ? (
        <Link href={'/app/settings/integrations' as Route} className="font-semibold text-brand">
          Open Integrations
        </Link>
      ) : null}
    </div>
  );
}

function ApprovalCard({
  workspaceId,
  approval,
  onChanged,
  showApplication = false,
}: {
  workspaceId: string;
  approval: ApprovalView;
  onChanged: () => void;
  showApplication?: boolean;
}) {
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const base = `/api/workspaces/${workspaceId}/approvals/${approval.id}`;
  const open =
    approval.status === 'pending' ||
    (approval.status === 'approved' && approval.executionStatus === 'not_started');

  async function act(path: string, body: unknown) {
    setBusy(true);
    setError(null);
    const res = await api(`${base}/${path}`, { body });
    setBusy(false);
    if (!res.ok) setError(res.error.message);
    else onChanged();
  }

  return (
    <li className="rounded-xl border border-line p-4 text-sm">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <p className="font-semibold">{ACTION_COPY[approval.actionType].label}</p>
          {showApplication && approval.opportunityTitle ? (
            <Link
              href={`/app/applications/${approval.applicationId}` as Route}
              className="text-brand hover:underline"
            >
              {approval.opportunityTitle}
              {approval.company ? ` · ${approval.company}` : ''}
              {approval.campaignName ? ` (${approval.campaignName})` : ''}
            </Link>
          ) : null}
          <p className="break-all text-muted">To: {approval.destination}</p>
        </div>
        <Badge tone={APPROVAL_TONE[approval.status]}>{APPROVAL_STATUS_COPY[approval.status]}</Badge>
      </div>
      <p className="mt-2 text-xs text-muted">
        Asked by {approval.requestedBy?.name ?? 'a former member'} · {when(approval.requestedAt)}
        {approval.decidedAt && approval.status !== 'pending'
          ? ` · ${approval.status === 'approved' && approval.authorizationKind ? AUTHORIZATION_COPY[approval.authorizationKind] : APPROVAL_STATUS_COPY[approval.status].toLowerCase()}${approval.decidedBy ? ` by ${approval.decidedBy.name ?? 'a member'}` : ''} · ${when(approval.decidedAt)}`
          : ''}
      </p>
      <p className="mt-1 text-xs text-muted">
        {DECISION_REASON_COPY[approval.decisionReason] ?? approval.decisionReason}
      </p>
      {approval.payloadSummary.documents?.length ? (
        <p className="mt-1 text-xs text-muted">
          Covers:{' '}
          {approval.payloadSummary.documents
            .map((d) => `${DOCUMENT_KIND_COPY[d.kind]?.label ?? d.kind} v${d.version}`)
            .join(', ')}
          {approval.payloadSummary.cvLabel ? ` · CV ${approval.payloadSummary.cvLabel}` : ''} ·
          fingerprint <span className="font-mono">{approval.payloadSha256.slice(0, 12)}</span>
        </p>
      ) : null}
      {approval.decisionNote ? <p className="mt-1">Note: {approval.decisionNote}</p> : null}
      {approval.status === 'approved' ? <ExecutionLine approval={approval} /> : null}
      {error ? (
        <div className="mt-2">
          <Alert>{error}</Alert>
        </div>
      ) : null}
      {approval.canDecide && open ? (
        <div className="mt-3 flex flex-col gap-2">
          {approval.status === 'pending' ? (
            <>
              <Field
                id={`note-${approval.id}`}
                label="Note (optional)"
                value={note}
                maxLength={1000}
                onChange={(e) => setNote(e.target.value)}
              />
              <div className="flex flex-wrap gap-2">
                <Button
                  size="sm"
                  disabled={busy}
                  onClick={() => void act('decision', { decision: 'approve', note: note || null })}
                >
                  Approve
                </Button>
                <Button
                  size="sm"
                  variant="danger"
                  disabled={busy}
                  onClick={() => void act('decision', { decision: 'reject', note: note || null })}
                >
                  Reject
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={busy}
                  onClick={() => void act('cancel', {})}
                >
                  Cancel request
                </Button>
              </div>
            </>
          ) : (
            <Button
              size="sm"
              variant="ghost"
              disabled={busy}
              onClick={() => void act('cancel', {})}
            >
              Withdraw approval
            </Button>
          )}
        </div>
      ) : null}
    </li>
  );
}

/** Pending approvals across the workspace (Applications page). */
export function PendingApprovals({
  workspaceId,
  approvals,
}: {
  workspaceId: string;
  approvals: ApprovalView[];
}) {
  const router = useRouter();
  return (
    <ul className="flex flex-col gap-3">
      {approvals.map((a) => (
        <ApprovalCard
          key={a.id}
          workspaceId={workspaceId}
          approval={a}
          showApplication
          onChanged={() => router.refresh()}
        />
      ))}
    </ul>
  );
}

function RequestApproval({
  workspaceId,
  detail,
  onChanged,
}: {
  workspaceId: string;
  detail: ApplicationDetail;
  onChanged: () => void;
}) {
  const preparing = isPreparing(detail.application.stage);
  const actions = EXTERNAL_ACTION_TYPES.filter((t) => preparing || t !== 'submit_application');
  const [action, setAction] = useState<ExternalActionType>(
    preparing ? 'submit_application' : 'send_followup',
  );
  const [destination, setDestination] = useState(
    preparing ? detail.opportunity.applicationUrl : '',
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const preview = detail.approvalPreview[action];
  const have = new Set(detail.documents.map((d) => d.kind));
  const ready = ACTION_DOCUMENTS[action].some((k) => have.has(k));
  const autopilot = !preview.required;

  async function submit() {
    setBusy(true);
    setError(null);
    const res = await api(
      `/api/workspaces/${workspaceId}/applications/${detail.application.id}/approvals`,
      { body: { actionType: action, destination: destination.trim() || null } },
    );
    setBusy(false);
    if (!res.ok) setError(res.error.message);
    else onChanged();
  }

  return (
    <div className="flex flex-col gap-3 rounded-xl bg-surface p-4">
      {error ? <Alert>{error}</Alert> : null}
      <div className="grid gap-3 sm:grid-cols-2">
        <SelectField
          id="approval-action"
          label="Action"
          value={action}
          onChange={(e) => {
            const next = e.target.value as ExternalActionType;
            setAction(next);
            setDestination(next === 'submit_application' ? detail.opportunity.applicationUrl : '');
          }}
        >
          {actions.map((a) => (
            <option key={a} value={a}>
              {ACTION_COPY[a].label}
            </option>
          ))}
        </SelectField>
        <Field
          id="approval-destination"
          label={ACTION_COPY[action].destinationLabel}
          value={destination}
          maxLength={2048}
          onChange={(e) => setDestination(e.target.value)}
          hint={ACTION_COPY[action].destinationHint}
        />
      </div>
      <p className="text-xs text-muted">
        Covers the latest{' '}
        {ACTION_DOCUMENTS[action]
          .map((k) => DOCUMENT_KIND_COPY[k].label.toLowerCase())
          .join(' and ')}
        {action === 'submit_application' && detail.application.cvLabel
          ? ` and the CV ${detail.application.cvLabel}`
          : ''}
        .{' '}
        {autopilot
          ? 'Autopilot will approve this automatically and record it in the audit log.'
          : 'It will wait for your approval.'}
      </p>
      {!ready ? (
        <p className="text-xs text-amber-800">
          Prepare the{' '}
          {ACTION_DOCUMENTS[action]
            .map((k) => DOCUMENT_KIND_COPY[k].label.toLowerCase())
            .join(' or ')}{' '}
          first.
        </p>
      ) : null}
      <div>
        <Button disabled={busy || !ready} onClick={() => void submit()}>
          {autopilot ? 'Record with Autopilot' : 'Ask for approval'}
        </Button>
      </div>
    </div>
  );
}

const EVENT_COPY: Record<string, string> = {
  'application.created': 'Application created',
  'application.cv_changed': 'CV changed',
  'application.document_saved': 'Draft saved',
  'application.stage_changed': 'Stage changed',
  'application.notes_updated': 'Notes updated',
  'approval.requested': 'Approval requested',
  'approval.auto_authorized': 'Approved automatically by Autopilot',
  'approval.approved': 'Approved',
  'approval.rejected': 'Rejected',
  'approval.cancelled': 'Approval cancelled',
  'approval.superseded': 'Approval replaced by a newer draft',
  'approval.returned_to_person': 'Returned for a person to approve',
  'email.sending': 'Sending from Gmail',
  'email.sent': 'Sent from Gmail',
  'email.failed': 'Not sent',
  'email.skipped': 'Not sent (no longer valid as approved)',
  'email.outcome_unknown': 'Sending could not be confirmed',
  'email.waiting_for_connection': 'Waiting for Gmail',
  'application.submitted': 'Application emailed',
  'follow_up.scheduled': 'Follow-up scheduled',
  'follow_up.cancelled': 'Follow-up cancelled',
};

function eventDetail(e: ApplicationDetail['events'][number]): string {
  const d = e.detail as Record<string, unknown>;
  if (e.kind === 'application.document_saved') {
    const kind = d.kind as DocumentKind;
    return `${DOCUMENT_KIND_COPY[kind]?.label ?? kind} v${String(d.version)}`;
  }
  if (e.kind === 'application.stage_changed') {
    const to = d.to as keyof typeof STAGE_COPY;
    return STAGE_COPY[to]?.label ?? String(d.to);
  }
  if (
    (e.kind.startsWith('approval.') || e.kind.startsWith('email.')) &&
    typeof d.actionType === 'string'
  ) {
    return ACTION_COPY[d.actionType as ExternalActionType]?.label ?? d.actionType;
  }
  return '';
}

/** The application page body. */
export function ApplicationWorkspace({
  workspaceId,
  detail,
  canChangeAutomation,
  gmailStatus = 'not_configured',
}: {
  workspaceId: string;
  detail: ApplicationDetail;
  canChangeAutomation: boolean;
  /** The viewer's own Gmail connection (M10). */
  gmailStatus?: IntegrationStatus;
}) {
  const router = useRouter();
  const [tab, setTab] = useState<DocumentKind>('cv_tailoring');
  const [error, setError] = useState<string | null>(null);
  const [notes, setNotes] = useState(detail.application.notes ?? '');
  const [busy, setBusy] = useState(false);
  const a = detail.application;
  const base = `/api/workspaces/${workspaceId}/applications/${a.id}`;
  const refresh = () => router.refresh();

  async function call(path: string, init: { method?: 'POST' | 'PUT' | 'PATCH'; body: unknown }) {
    setBusy(true);
    setError(null);
    const res = await api(`${base}${path}`, init);
    setBusy(false);
    if (!res.ok) setError(res.error.message);
    else refresh();
  }

  return (
    <div className="flex flex-col gap-6">
      {error ? <Alert>{error}</Alert> : null}
      <AutopilotBanner
        workspaceId={workspaceId}
        campaignId={detail.campaign.id}
        mode={detail.campaign.automation.mode}
        canChange={canChangeAutomation && detail.campaign.status !== 'archived'}
      />

      <Card>
        <CardHeader
          title="CV for this application"
          description="Drafts prefer information taken from this CV. Changing it replaces open approvals."
        />
        {detail.campaign.cvs.length === 0 ? (
          <p className="text-sm text-muted">
            This campaign has no CV selected.{' '}
            <Link
              href={`/app/campaigns/${detail.campaign.id}` as Route}
              className="font-semibold text-brand"
            >
              Choose one on the campaign
            </Link>
            .
          </p>
        ) : (
          <SelectField
            id="application-cv"
            label="CV"
            value={a.cvId ?? ''}
            disabled={busy || !isPreparing(a.stage)}
            onChange={(e) => void call('/cv', { method: 'PUT', body: { cvId: e.target.value } })}
            hint={a.cvLabel ? `Using ${a.cvLabel}` : 'No CV recorded yet.'}
          >
            {a.cvId ? null : <option value="">Choose a CV</option>}
            {detail.campaign.cvs.map((cv) => (
              <option key={cv.cvId} value={cv.cvId}>
                {cv.title}
                {cv.isPrimary ? ' (primary)' : ''}
              </option>
            ))}
          </SelectField>
        )}
      </Card>

      <Card>
        <CardHeader
          title="Drafts"
          description="Written only from information you provided or verified in this campaign. Hover a reference to see what a sentence rests on."
        />
        <div role="tablist" aria-label="Draft kinds" className="mb-4 flex w-full overflow-x-auto">
          <div className="inline-flex gap-1 rounded-control border border-line bg-white p-1 shadow-card">
            {DOCUMENT_KINDS.map((k) => {
              const has = detail.documents.some((d) => d.kind === k);
              return (
                <button
                  key={k}
                  type="button"
                  role="tab"
                  aria-selected={tab === k}
                  onClick={() => setTab(k)}
                  className={cx(
                    'whitespace-nowrap rounded-lg px-3.5 py-1.5 text-sm font-medium transition-colors',
                    tab === k
                      ? 'bg-ink text-white shadow-sm'
                      : 'text-muted hover:bg-slate-100 hover:text-ink',
                  )}
                >
                  {DOCUMENT_KIND_COPY[k].label}
                  {has ? ' •' : ''}
                </button>
              );
            })}
          </div>
        </div>
        <DraftPanel
          key={tab}
          workspaceId={workspaceId}
          detail={detail}
          kind={tab}
          onChanged={refresh}
        />
      </Card>

      <Card>
        <CardHeader
          title="Approvals"
          description="Every action that would represent you outside ZUILT needs an approval record: what, where, which exact drafts, who authorised it and when."
        />
        <div className="flex flex-col gap-4">
          <Alert tone="info">{executionNotice(detail.capabilities.emailSending)}</Alert>
          {detail.capabilities.emailSending && gmailStatus !== 'connected' ? (
            <Alert tone="warning">
              {gmailStatus === 'reconnect_required'
                ? 'Your Gmail connection stopped working. '
                : 'Your Gmail is not connected, so emails you ask for will wait until you connect it. '}
              <Link
                href={'/app/settings/integrations' as Route}
                className="font-semibold underline"
              >
                {gmailStatus === 'reconnect_required' ? 'Reconnect Gmail' : 'Connect Gmail'}
              </Link>
            </Alert>
          ) : null}
          {!isClosed(a.stage) && detail.campaign.status === 'active' ? (
            <RequestApproval workspaceId={workspaceId} detail={detail} onChanged={refresh} />
          ) : (
            <p className="text-sm text-muted">
              {isClosed(a.stage)
                ? 'This application is closed, so no new approvals are needed.'
                : 'Resume the campaign to ask for approvals.'}
            </p>
          )}
          {detail.approvals.length ? (
            <ul className="flex flex-col gap-3">
              {detail.approvals.map((ap) => (
                <ApprovalCard
                  key={ap.id}
                  workspaceId={workspaceId}
                  approval={ap}
                  onChanged={refresh}
                />
              ))}
            </ul>
          ) : (
            <p className="text-sm text-muted">No approvals yet.</p>
          )}
        </div>
      </Card>

      <Card>
        <CardHeader
          title="Follow-ups"
          description="Schedule your follow-up message for a date. It is an approval like any other: it waits for a person unless Autopilot covers it, and is sent from Gmail at that time."
        />
        <FollowUps workspaceId={workspaceId} detail={detail} onChanged={refresh} />
      </Card>

      <Card>
        <CardHeader title="Tracking" description="Keep the application’s progress up to date." />
        <div className="flex flex-col gap-4">
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <span className="text-muted">Now:</span> <StageBadge stage={a.stage} />
            {a.appliedAt ? (
              <span className="text-muted">
                · applied {when(a.appliedAt)}
                {a.appliedVia === 'manual' ? ' (by you)' : ''}
              </span>
            ) : null}
          </div>
          {nextStages(a.stage).length ? (
            <div className="flex flex-wrap gap-2">
              {nextStages(a.stage).map((s) => (
                <Button
                  key={s}
                  size="sm"
                  variant={s === 'withdrawn' ? 'ghost' : 'secondary'}
                  disabled={busy}
                  onClick={() => void call('/stage', { body: { stage: s } })}
                >
                  {s === 'applied'
                    ? 'I applied myself'
                    : `Mark as ${STAGE_COPY[s].label.toLowerCase()}`}
                </Button>
              ))}
            </div>
          ) : null}
          {isPreparing(a.stage) ? (
            <p className="text-xs text-muted">
              Marking it applied cancels open approvals so nothing is sent twice.
            </p>
          ) : null}
          <TextAreaField
            id="application-notes"
            label="Notes"
            value={notes}
            rows={3}
            maxLength={4000}
            onChange={(e) => setNotes(e.target.value)}
          />
          <div>
            <Button
              size="sm"
              variant="secondary"
              disabled={busy || notes === (a.notes ?? '')}
              onClick={() =>
                void call('', { method: 'PATCH', body: { notes: notes.trim() || null } })
              }
            >
              Save notes
            </Button>
          </div>
        </div>
      </Card>

      <Card>
        <CardHeader title="History" description="Everything that happened to this application." />
        <ol className="flex flex-col gap-2 text-sm">
          {detail.events.map((e) => (
            <li key={e.id} className="flex flex-wrap gap-x-2">
              <span className="font-medium">{EVENT_COPY[e.kind] ?? e.kind}</span>
              {eventDetail(e) ? <span>{eventDetail(e)}</span> : null}
              <span className="text-muted">
                · {e.actor ? (e.actor.name ?? 'a member') : 'ZUILT'} · {when(e.createdAt)}
              </span>
            </li>
          ))}
        </ol>
      </Card>
    </div>
  );
}

const FOLLOW_UP_COPY: Record<FollowUpView['status'], { label: string; tone: BadgeTone }> = {
  awaiting_approval: { label: 'Waiting for approval', tone: 'warning' },
  scheduled: { label: 'Scheduled', tone: 'brand' },
  waiting_for_connection: { label: 'Waiting for Gmail', tone: 'warning' },
  sending: { label: 'Sending', tone: 'brand' },
  sent: { label: 'Sent', tone: 'success' },
  not_sent: { label: 'Not sent', tone: 'danger' },
  outcome_unknown: { label: 'Check your Sent folder', tone: 'warning' },
  cancelled: { label: 'Cancelled', tone: 'neutral' },
};

/** A local date-time value (for <input type="datetime-local">) a week from now at 09:00. */
function defaultFollowUpTime(): string {
  const d = new Date(Date.now() + 7 * 86_400_000);
  d.setHours(9, 0, 0, 0);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function FollowUps({
  workspaceId,
  detail,
  onChanged,
}: {
  workspaceId: string;
  detail: ApplicationDetail;
  onChanged: () => void;
}) {
  const lastRecipient =
    detail.approvals.find((ap) => ap.execution?.status === 'sent' && /@/.test(ap.destination))
      ?.destination ?? '';
  const [recipient, setRecipient] = useState(lastRecipient);
  const [at, setAt] = useState(defaultFollowUpTime);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const hasDraft = detail.documents.some((d) => d.kind === 'follow_up_message');
  const canSchedule = !isClosed(detail.application.stage) && detail.campaign.status === 'active';
  const autopilot = !detail.approvalPreview.send_followup.required;

  async function schedule() {
    setBusy(true);
    setError(null);
    const parsed = new Date(at);
    if (Number.isNaN(parsed.getTime())) {
      setBusy(false);
      setError('Choose a date and time.');
      return;
    }
    const res = await api(
      `/api/workspaces/${workspaceId}/applications/${detail.application.id}/follow-ups`,
      { body: { recipient: recipient.trim(), scheduledFor: parsed.toISOString() } },
    );
    setBusy(false);
    if (!res.ok) setError(res.error.message);
    else onChanged();
  }

  async function cancel(id: string) {
    setBusy(true);
    setError(null);
    const res = await api(`/api/workspaces/${workspaceId}/follow-ups/${id}/cancel`, { body: {} });
    setBusy(false);
    if (!res.ok) setError(res.error.message);
    else onChanged();
  }

  return (
    <div className="flex flex-col gap-4">
      {error ? <Alert>{error}</Alert> : null}
      {canSchedule ? (
        <div className="flex flex-col gap-3 rounded-xl bg-surface p-4">
          <div className="grid gap-3 sm:grid-cols-2">
            <Field
              id="follow-up-recipient"
              label="Recipient email address"
              type="email"
              value={recipient}
              maxLength={320}
              onChange={(e) => setRecipient(e.target.value)}
              hint="Type it yourself. ZUILT never guesses email addresses."
            />
            <Field
              id="follow-up-time"
              label="Send on"
              type="datetime-local"
              value={at}
              onChange={(e) => setAt(e.target.value)}
              hint="Your local time. Up to 180 days ahead."
            />
          </div>
          <p className="text-xs text-muted">
            Sends the latest follow-up message draft
            {autopilot
              ? '. Autopilot will approve it automatically and record it in the audit log.'
              : ' once a person approves it.'}
          </p>
          {!hasDraft ? (
            <p className="text-xs text-amber-800">Write the follow-up message draft first.</p>
          ) : null}
          <div>
            <Button
              disabled={busy || !hasDraft || !recipient.trim()}
              onClick={() => void schedule()}
            >
              Schedule follow-up
            </Button>
          </div>
        </div>
      ) : null}
      {detail.followUps.length ? (
        <ul className="flex flex-col gap-2">
          {detail.followUps.map((f) => (
            <li
              key={f.id}
              className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-line p-3 text-sm"
            >
              <div className="min-w-0">
                <p className="break-all font-medium">To {f.recipient}</p>
                <p className="text-xs text-muted">
                  {when(f.scheduledFor)} · scheduled by {f.createdBy?.name ?? 'a former member'}
                </p>
              </div>
              <div className="flex items-center gap-2">
                <Badge tone={FOLLOW_UP_COPY[f.status].tone}>{FOLLOW_UP_COPY[f.status].label}</Badge>
                {f.canCancel ? (
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={busy}
                    onClick={() => void cancel(f.id)}
                  >
                    Cancel
                  </Button>
                ) : null}
              </div>
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-sm text-muted">No follow-ups scheduled.</p>
      )}
    </div>
  );
}

/** "Prepare application" / "Open application" on an opportunity card. */
export function PrepareApplicationButton({
  workspaceId,
  campaignId,
  opportunityId,
  application,
  canPrepare,
}: {
  workspaceId: string;
  campaignId: string;
  opportunityId: string;
  application: { id: string; stage: keyof typeof STAGE_COPY } | undefined;
  canPrepare: boolean;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (application) {
    return (
      <Link
        href={`/app/applications/${application.id}` as Route}
        className="inline-flex items-center gap-2 text-sm font-semibold text-brand"
      >
        Open application <StageBadge stage={application.stage} />
      </Link>
    );
  }
  if (!canPrepare) return null;
  async function prepare() {
    setBusy(true);
    setError(null);
    const res = await api<{ application: { id: string } }>(
      `/api/workspaces/${workspaceId}/campaigns/${campaignId}/applications`,
      { body: { opportunityId } },
    );
    setBusy(false);
    if (!res.ok) setError(res.error.message);
    else router.push(`/app/applications/${res.data.application.id}` as Route);
  }
  return (
    <span className="inline-flex flex-col gap-1">
      <Button size="sm" disabled={busy} onClick={() => void prepare()}>
        Prepare application
      </Button>
      {error ? <span className="text-xs text-red-600">{error}</span> : null}
    </span>
  );
}
