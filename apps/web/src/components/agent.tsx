'use client';

import type { Route } from 'next';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useState, type FormEvent } from 'react';
import { AI_NOT_CONFIGURED_COPY, MESSAGE_MAX_CHARS } from '@zuilt/agent/model';
import type {
  AgentExecutionView,
  Assessment,
  ClarificationView,
  ConversationDetail,
  ConversationView,
  MessageView,
  Requirement,
  SuggestionView,
} from '@zuilt/agent';
import { api } from '@/lib/client/api';
import { firstError } from './profile-editor';
import { EXECUTION_STATUS_COPY, ExecutionSteps, isOpen } from './activity';
import { Alert, Button, Icon, Spinner } from './ui';

/**
 * The central assistant (spec §4.4): one conversation per scope, the questions it asks,
 * what it saved and the suggestions waiting for confirmation. Every write goes through
 * the API, which re-checks access and saves answers only at the conversation's scope.
 */

export type AgentDetail = ConversationDetail & {
  assessment: Pick<Assessment, 'requirements' | 'blocked'>;
  aiConfigured: boolean;
};

const inputClass =
  'w-full rounded-control border border-line-strong bg-white px-3.5 py-2.5 text-sm text-ink shadow-[0_1px_2px_rgb(15_23_42/0.04)] outline-none transition placeholder:text-subtle hover:border-slate-400 focus:border-brand focus:ring-4 focus:ring-brand/15';

export function NewConversationForm({
  workspaceId,
  campaigns,
  defaultCampaignId,
}: {
  workspaceId: string;
  campaigns: { id: string; name: string }[];
  defaultCampaignId?: string | null;
}) {
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  async function start(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const scope = String(new FormData(event.currentTarget).get('scope') ?? '');
    setBusy(true);
    const res = await api<{ conversation: ConversationView }>(
      `/api/workspaces/${workspaceId}/agent/conversations`,
      { body: scope ? { campaignId: scope } : {} },
    );
    setBusy(false);
    if (!res.ok) return setError(firstError(res));
    router.push(`/app/agent/${res.data.conversation.id}` as Route);
  }
  return (
    <form onSubmit={start} className="flex flex-col gap-3 sm:flex-row sm:items-end">
      <div className="flex flex-1 flex-col gap-1.5">
        <label htmlFor="scope" className="text-sm font-medium">
          What is this conversation about?
        </label>
        <select
          id="scope"
          name="scope"
          defaultValue={defaultCampaignId ?? ''}
          className={inputClass}
        >
          <option value="">My profile and workspace</option>
          {campaigns.map((c) => (
            <option key={c.id} value={c.id}>
              Campaign: {c.name}
            </option>
          ))}
        </select>
      </div>
      <Button type="submit" disabled={busy}>
        {busy ? 'Starting…' : 'Start conversation'}
      </Button>
      {error ? <Alert>{error}</Alert> : null}
    </form>
  );
}

function ExecutionProgress({
  payload,
  executions,
}: {
  payload: Record<string, unknown>;
  executions: AgentExecutionView[];
}) {
  const orchestration = payload.orchestration as { executionId?: unknown } | undefined;
  if (!orchestration || typeof orchestration.executionId !== 'string') return null;
  const execution = executions.find((e) => e.id === orchestration.executionId);
  if (!execution || execution.steps.length === 0) return null;
  return (
    <div className="mt-3 border-t border-slate-100 pt-2" aria-label="Assistant work plan">
      <p className="text-xs font-semibold text-ink">
        Work plan · {EXECUTION_STATUS_COPY[execution.status]}
      </p>
      <div className="mt-1">
        <ExecutionSteps steps={execution.steps} compact />
      </div>
      <Link
        href={'/app/activity' as Route}
        className="mt-1 inline-flex text-xs font-semibold text-brand"
      >
        See all activity
      </Link>
    </div>
  );
}

function authorLabel(m: MessageView): string {
  if (m.role === 'user') return 'You';
  if (m.generatedBy === 'ai') return 'ZUILT assistant';
  if (m.generatedBy === 'rules') return 'ZUILT checks (rules, not AI)';
  return 'ZUILT';
}

const STATUS_TONE: Record<Requirement['status'], string> = {
  satisfied: 'bg-emerald-50 text-emerald-800',
  missing: 'bg-amber-50 text-amber-800',
  contradictory: 'bg-red-50 text-red-800',
};

export function RequirementList({ requirements }: { requirements: Requirement[] }) {
  return (
    <ul className="flex flex-col gap-2">
      {requirements.map((r) => (
        <li key={r.key} className="text-sm">
          <div className="flex flex-wrap items-center gap-2">
            <span
              className={`rounded-full px-2 py-0.5 text-xs font-medium ${STATUS_TONE[r.status]}`}
            >
              {r.status === 'satisfied' ? 'OK' : r.status === 'missing' ? 'Missing' : 'Conflict'}
            </span>
            <span className="font-medium">{r.label}</span>
            {r.blocking && r.status !== 'satisfied' ? (
              <span className="text-xs text-red-700">blocks applications</span>
            ) : null}
          </div>
          <p className="mt-0.5 text-xs text-muted">{r.detail}</p>
        </li>
      ))}
    </ul>
  );
}

function ClarificationCard({
  q,
  onAnswer,
  onDismiss,
}: {
  q: ClarificationView;
  onAnswer: (q: ClarificationView, answer: string) => Promise<string | null>;
  onDismiss: (q: ClarificationView) => Promise<string | null>;
}) {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  if (q.status !== 'open') {
    return (
      <div className="rounded-lg border border-line bg-slate-50 px-3 py-2 text-xs text-muted">
        <span className="font-medium text-ink">{q.label}</span> ·{' '}
        {q.status === 'answered'
          ? `answered: ${q.answerType === 'choice' ? (q.options.find((o) => o.value === q.answer)?.label ?? q.answer) : q.answer} (saved to ${q.savesTo})`
          : 'skipped'}
      </div>
    );
  }
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const answer = String(new FormData(event.currentTarget).get('answer') ?? '');
    setBusy(true);
    setError(await onAnswer(q, answer));
    setBusy(false);
  }
  return (
    <form
      onSubmit={submit}
      className="flex flex-col gap-2 rounded-lg border border-brand-200 bg-brand-50/50 p-3"
    >
      <p className="text-sm font-medium">{q.question}</p>
      <p className="text-xs text-muted">
        {q.reason ? `${q.reason} ` : ''}Your answer is saved to {q.savesTo}.{' '}
        {q.generatedBy === 'rules' ? 'Asked by ZUILT’s checks.' : 'Asked by the assistant.'}
        {q.blocking ? ' Needed before applications can be prepared.' : ''}
      </p>
      {q.answerType === 'choice' ? (
        <select name="answer" className={inputClass} aria-label={q.label}>
          {q.options.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>
      ) : (
        <textarea
          name="answer"
          rows={2}
          maxLength={2000}
          className={inputClass}
          aria-label={q.label}
        />
      )}
      {error ? <Alert>{error}</Alert> : null}
      <div className="flex gap-2">
        <Button type="submit" disabled={busy}>
          Save answer
        </Button>
        <Button
          type="button"
          variant="ghost"
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            setError(await onDismiss(q));
            setBusy(false);
          }}
        >
          Skip
        </Button>
      </div>
    </form>
  );
}

function SuggestionRow({
  s,
  workspaceId,
  campaignId,
  onChanged,
}: {
  s: SuggestionView;
  workspaceId: string;
  campaignId: string | null;
  onChanged: () => void;
}) {
  const [error, setError] = useState<string | null>(null);
  async function act(kind: 'confirm' | 'remove') {
    const res =
      s.target === 'campaign_context' && campaignId
        ? kind === 'confirm'
          ? await api(
              `/api/workspaces/${workspaceId}/campaigns/${campaignId}/context/${s.id}/confirm`,
              { body: {} },
            )
          : await api(`/api/workspaces/${workspaceId}/campaigns/${campaignId}/context/${s.id}`, {
              method: 'DELETE',
            })
        : await api(`/api/workspaces/${workspaceId}/profile/facts/${s.id}/review`, {
            body: { decision: kind === 'confirm' ? 'accept' : 'reject' },
          });
    if (!res.ok) return setError(res.error.message);
    onChanged();
  }
  return (
    <li className="flex flex-col gap-1 py-2 text-sm">
      <p>{s.status === 'removed' ? <span className="text-muted">Removed</span> : s.text}</p>
      {s.evidence ? <p className="text-xs text-muted">From your words: “{s.evidence}”</p> : null}
      <p className="text-xs text-muted">
        {s.status === 'unverified'
          ? `Unverified suggestion${s.confidence !== null ? ` · confidence ${Math.round(s.confidence * 100)}%` : ''} · not used until you confirm it`
          : s.status === 'confirmed'
            ? 'Confirmed by you'
            : s.status === 'rejected'
              ? 'Rejected'
              : ''}
      </p>
      {s.status === 'unverified' ? (
        <div className="flex gap-2">
          <Button variant="secondary" onClick={() => act('confirm')}>
            Confirm
          </Button>
          <Button variant="ghost" onClick={() => act('remove')}>
            {s.target === 'campaign_context' ? 'Remove' : 'Reject'}
          </Button>
        </div>
      ) : null}
      {error ? <Alert>{error}</Alert> : null}
    </li>
  );
}

export function AgentChat({ workspaceId, initial }: { workspaceId: string; initial: AgentDetail }) {
  const router = useRouter();
  const [detail, setDetail] = useState(initial);
  const [error, setError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [draft, setDraft] = useState('');
  const c = detail.conversation;
  const base = `/api/workspaces/${workspaceId}/agent/conversations/${c.id}`;
  const readOnly = c.campaign?.status === 'archived';

  async function refresh() {
    const res = await api<AgentDetail>(base);
    if (res.ok) setDetail(res.data);
  }

  // Background specialists report progress: refresh while any of their work is open.
  const workOpen = detail.executions.some(isOpen);
  useEffect(() => {
    if (!workOpen) return;
    const timer = setInterval(async () => {
      const res = await api<AgentDetail>(base);
      if (res.ok) setDetail(res.data);
    }, 4_000);
    return () => clearInterval(timer);
  }, [workOpen, base]);

  async function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!draft.trim()) return;
    setSending(true);
    setError(null);
    const res = await api<AgentDetail>(`${base}/messages`, { body: { content: draft } });
    setSending(false);
    if (!res.ok) return setError(firstError(res) ?? res.error.message);
    setDraft('');
    setDetail(res.data);
  }

  const answer = async (q: ClarificationView, value: string) => {
    const res = await api<AgentDetail>(`${base}/clarifications/${q.id}/answer`, {
      body: { answer: value },
    });
    if (!res.ok) return firstError(res) ?? res.error.message;
    setDetail(res.data);
    return null;
  };
  const dismiss = async (q: ClarificationView) => {
    const res = await api<AgentDetail>(`${base}/clarifications/${q.id}/dismiss`, { body: {} });
    if (!res.ok) return res.error.message;
    setDetail(res.data);
    return null;
  };

  const questionsFor = (messageId: string) =>
    detail.clarifications.filter((q) => q.askedInMessageId === messageId);
  const suggestionsFor = (messageId: string) =>
    detail.suggestions.filter((s) => s.messageId === messageId);

  return (
    <div className="grid gap-6 lg:grid-cols-[1fr_20rem]">
      <section aria-label="Conversation" className="flex min-w-0 flex-col gap-4">
        {!detail.aiConfigured ? <Alert tone="info">{AI_NOT_CONFIGURED_COPY}</Alert> : null}
        {readOnly ? (
          <Alert tone="info">This campaign is archived, so this conversation is read-only.</Alert>
        ) : null}
        {detail.messages.length === 0 ? (
          <div className="flex flex-col items-center rounded-card border border-dashed border-line-strong bg-white/60 px-6 py-10 text-center">
            <span className="grid h-11 w-11 place-items-center rounded-xl bg-gradient-to-br from-brand-500 to-violet-600 text-white shadow-glow">
              <Icon name="agent" className="h-5 w-5" />
            </span>
            <p className="mt-4 text-[15px] font-semibold text-ink">Start the conversation</p>
            <p className="mt-1 max-w-sm text-sm text-muted">
              Tell ZUILT what you want to achieve. It will check what it already knows and ask only
              for what is missing.
            </p>
          </div>
        ) : null}
        <ol className="flex flex-col gap-4">
          {detail.messages.map((m) => (
            <li
              key={m.id}
              className={`flex flex-col gap-2 ${m.role === 'user' ? 'items-end' : 'items-start'}`}
            >
              <div
                className={`max-w-[90%] rounded-2xl px-4 py-3 text-sm leading-relaxed shadow-card ${
                  m.role === 'user'
                    ? 'rounded-br-md bg-gradient-to-br from-brand-600 to-brand-700 text-white'
                    : m.kind === 'notice'
                      ? 'rounded-bl-md border border-line bg-surface text-slate-700'
                      : 'rounded-bl-md border border-line bg-white text-ink'
                }`}
              >
                <p
                  className={`mb-1 text-xs font-semibold ${m.role === 'user' ? 'text-brand-100' : 'text-muted'}`}
                >
                  {authorLabel(m)}
                </p>
                <p className="whitespace-pre-line break-words">{m.content}</p>
                <References payload={m.payload} />
                <ExecutionProgress payload={m.payload} executions={detail.executions} />
              </div>
              {questionsFor(m.id).map((q) => (
                <div key={q.id} className="w-full max-w-[90%]">
                  <ClarificationCard q={q} onAnswer={answer} onDismiss={dismiss} />
                </div>
              ))}
              {suggestionsFor(m.id).length > 0 ? (
                <div className="w-full max-w-[90%] rounded-lg border border-amber-200 bg-amber-50/40 px-3 py-1">
                  <p className="pt-2 text-xs font-semibold text-amber-900">
                    Suggested from what you said — saved to{' '}
                    {c.campaign ? 'this campaign' : 'your profile review queue'} as unverified
                  </p>
                  <ul className="divide-y divide-amber-100">
                    {suggestionsFor(m.id).map((s) => (
                      <SuggestionRow
                        key={s.id}
                        s={s}
                        workspaceId={workspaceId}
                        campaignId={c.campaign?.id ?? null}
                        onChanged={refresh}
                      />
                    ))}
                  </ul>
                </div>
              ) : null}
            </li>
          ))}
        </ol>
        {!readOnly ? (
          <form
            onSubmit={send}
            className="sticky bottom-3 flex flex-col gap-2 rounded-card border border-line bg-white/95 p-3 shadow-raised backdrop-blur"
          >
            <label htmlFor="agent-message" className="sr-only">
              Message
            </label>
            <textarea
              id="agent-message"
              rows={3}
              maxLength={MESSAGE_MAX_CHARS}
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              placeholder="Ask a question or describe what you want to achieve…"
              className={`${inputClass} resize-none border-transparent shadow-none hover:border-transparent focus:border-transparent focus:ring-0`}
            />
            {error ? <Alert>{error}</Alert> : null}
            <div className="flex items-center justify-between gap-2">
              <span className="px-1 text-xs text-muted">
                ZUILT does not send or submit anything on your behalf in this version.
              </span>
              <Button type="submit" disabled={sending || !draft.trim()}>
                {sending ? <Spinner /> : <Icon name="send" className="h-4 w-4" />}
                {sending ? 'Thinking…' : 'Send'}
              </Button>
            </div>
          </form>
        ) : null}
      </section>
      <aside className="flex flex-col gap-4" aria-label="What ZUILT knows">
        <div className="rounded-card border border-line bg-white p-5 shadow-card">
          <h2 className="text-sm font-semibold text-ink">What ZUILT checked</h2>
          <p className="mb-3 mt-1 text-xs text-muted">
            ZUILT’s own rules, using{' '}
            {c.campaign ? (
              <Link
                className="font-semibold text-brand"
                href={`/app/campaigns/${c.campaign.id}` as Route}
              >
                this campaign
              </Link>
            ) : (
              <Link className="font-semibold text-brand" href={'/app/profile' as Route}>
                your profile
              </Link>
            )}{' '}
            and your CV library.
          </p>
          <RequirementList requirements={detail.assessment.requirements} />
        </div>
        <ConversationActions
          workspaceId={workspaceId}
          conversation={c}
          onRenamed={() => router.refresh()}
        />
      </aside>
    </div>
  );
}

function References({ payload }: { payload: Record<string, unknown> }) {
  const refs = Array.isArray(payload.references)
    ? (payload.references as { type: string; id: string }[])
    : [];
  const tools = Array.isArray(payload.toolsUsed) ? (payload.toolsUsed as string[]) : [];
  if (refs.length === 0 && tools.length === 0) return null;
  return (
    <p className="mt-2 text-xs text-muted">
      {refs.length > 0 ? `Based on ${refs.length} saved record${refs.length === 1 ? '' : 's'}` : ''}
      {refs.some((r) => r.type === 'campaign')
        ? refs
            .filter((r) => r.type === 'campaign')
            .map((r) => (
              <Link
                key={r.id}
                href={`/app/campaigns/${r.id}` as Route}
                className="ml-1 font-semibold text-brand"
              >
                · campaign
              </Link>
            ))
        : null}
      {tools.length > 0 ? `${refs.length > 0 ? ' · ' : ''}looked up your workspace` : ''}
    </p>
  );
}

function ConversationActions({
  workspaceId,
  conversation,
  onRenamed,
}: {
  workspaceId: string;
  conversation: ConversationView;
  onRenamed: () => void;
}) {
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const base = `/api/workspaces/${workspaceId}/agent/conversations/${conversation.id}`;
  async function rename(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const title = String(new FormData(event.currentTarget).get('title') ?? '');
    const res = await api(base, { method: 'PATCH', body: { title } });
    if (!res.ok) return setError(firstError(res));
    setError(null);
    onRenamed();
  }
  return (
    <div className="rounded-card border border-line bg-white p-4">
      <form onSubmit={rename} className="flex flex-col gap-2">
        <label htmlFor="title" className="text-sm font-semibold">
          Conversation title
        </label>
        <input
          id="title"
          name="title"
          defaultValue={conversation.title ?? ''}
          maxLength={120}
          className={inputClass}
        />
        <Button type="submit" variant="secondary">
          Rename
        </Button>
      </form>
      <Button
        variant="ghost"
        className="mt-3 text-red-600 hover:text-red-700"
        onClick={async () => {
          if (
            !window.confirm(
              'Delete this conversation? Answers already saved stay where they were saved.',
            )
          )
            return;
          const res = await api(base, { method: 'DELETE' });
          if (!res.ok) return setError(res.error.message);
          router.push('/app/agent' as Route);
        }}
      >
        Delete conversation
      </Button>
      {error ? <Alert>{error}</Alert> : null}
    </div>
  );
}
