'use client';

import type { Route } from 'next';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { AI_NOT_CONFIGURED_COPY, MESSAGE_MAX_CHARS } from '@zuilt/agent/model';
import type {
  ActionView,
  AgentExecutionView,
  Assessment,
  Briefing,
  MemoryView,
  RemovedClaim,
  ClarificationView,
  ConversationDetail,
  ConversationView,
  MessageView,
  Requirement,
  SuggestionView,
} from '@zuilt/agent';
import { api, streamApi } from '@/lib/client/api';
import {
  ActionCard,
  BriefingPanel,
  MemoryChip,
  RemovedClaimsNote,
  ToolActivity,
  applyStreamEvent,
  emptyLive,
  type LiveReply,
} from './agent-assistant';
import { firstError } from './profile-editor';
import { EXECUTION_STATUS_COPY, ExecutionSteps, isOpen } from './activity';
import { ChatMarkdown } from './chat-markdown';
import { Alert, Badge, Button, ButtonLink, Icon, LogoMark, cx } from './ui';
import { Dialog } from './ui-client';

/**
 * The central assistant (spec §4.4) as a single, full-height chat: a centred message
 * column, a sticky composer, the questions it asks, what it saved and the suggestions
 * waiting for confirmation. There is no conversation list on the agent page; a thread
 * opened by link (/app/agent/[id]) still loads, and "New chat" starts a fresh one.
 * Every write goes through the API, which re-checks access and saves answers only at
 * the conversation's scope.
 */

export type AgentDetail = ConversationDetail & {
  assessment: Pick<Assessment, 'requirements' | 'blocked'>;
  aiConfigured: boolean;
  /** Confirm cards and Autopilot results proposed in this conversation. */
  actions: ActionView[];
  /** Memories saved from this conversation that still exist. */
  memories: MemoryView[];
  /** A reply is being written on the server right now. */
  running?: boolean;
};

/** Where the agent page hands a new chat's first message to the thread page. */
export const FIRST_MESSAGE_KEY = (conversationId: string) => `zuilt:agent:first:${conversationId}`;

const inputClass =
  'w-full rounded-control border border-line-strong bg-white px-3.5 py-2.5 text-sm text-ink shadow-[0_1px_2px_rgb(15_23_42/0.04)] outline-none transition placeholder:text-subtle hover:border-slate-400 focus:border-brand focus:ring-4 focus:ring-brand/15';

/** Starter prompts on the empty chat. Clicking one sends it as the first message. */
export const SUGGESTED_PROMPTS: { title: string; prompt: string }[] = [
  {
    title: 'Plan my job search',
    prompt: 'Help me plan my job search. What do you need to know about me first?',
  },
  {
    title: 'Strengthen my profile',
    prompt: 'Look at my profile and CV library. What is missing or could be stronger?',
  },
  {
    title: 'Find roles that fit',
    prompt: 'What kinds of roles fit my experience, and what should I be searching for?',
  },
  {
    title: 'Start a campaign',
    prompt: 'I want to start a new job campaign. Walk me through what you need from me.',
  },
];

export const CAMPAIGN_PROMPTS: { title: string; prompt: string }[] = [
  {
    title: 'What is still missing?',
    prompt: 'What does this campaign still need before applications can be prepared?',
  },
  {
    title: 'Sharpen the target',
    prompt: 'Help me sharpen the roles and companies this campaign is aiming for.',
  },
  {
    title: 'Find opportunities',
    prompt: 'Find opportunities that match this campaign.',
  },
  {
    title: 'Check my CV fit',
    prompt: 'Which of my CVs fits this campaign best, and what should change?',
  },
];

/** Enter sends; Shift+Enter (or Enter while an IME is composing) inserts a new line. */
export function composerKeyAction(e: {
  key: string;
  shiftKey: boolean;
  isComposing?: boolean;
}): 'send' | 'newline' | null {
  if (e.key !== 'Enter') return null;
  if (e.isComposing || e.shiftKey) return 'newline';
  return 'send';
}

// ---- Layout ---------------------------------------------------------------------

/** Full-height chat frame inside the app shell (cancels the shell's page padding). */
export function ChatFrame({ header, children }: { header: ReactNode; children: ReactNode }) {
  return (
    <div
      data-agent-chat
      className="-mx-4 -my-6 flex h-[calc(100dvh-3.8rem)] min-h-[28rem] flex-col bg-white sm:-mx-6 sm:-my-8 lg:-mx-10 lg:-my-10 lg:h-dvh lg:border-x lg:border-line"
    >
      <header className="z-10 flex shrink-0 items-center gap-3 border-b border-line bg-white/90 px-4 py-3 backdrop-blur-xl sm:px-6">
        {header}
      </header>
      <div className="relative flex min-h-0 flex-1 flex-col">{children}</div>
    </div>
  );
}

function ChatTitle({ title, subtitle }: { title: string; subtitle: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-1 items-center gap-3">
      <span className="hidden sm:block">
        <LogoMark className="h-9 w-9" />
      </span>
      <div className="min-w-0">
        <h1 className="truncate text-[15px] font-semibold tracking-tight text-ink" title={title}>
          {title}
        </h1>
        <p className="truncate text-xs text-muted">{subtitle}</p>
      </div>
    </div>
  );
}

/** Loading state for the agent routes: the chat frame with placeholder messages. */
export function ChatSkeleton() {
  return (
    <ChatFrame header={<ChatTitle title="Agent" subtitle="Loading your conversation…" />}>
      <div role="status" aria-label="Loading conversation" className="flex-1 overflow-hidden">
        <div className="mx-auto flex w-full max-w-3xl flex-col gap-6 px-4 py-8 sm:px-6">
          <div className="skeleton ml-auto h-10 w-2/5 animate-shimmer rounded-3xl" />
          <div className="flex gap-3">
            <div className="skeleton h-8 w-8 shrink-0 animate-shimmer rounded-[0.6rem]" />
            <div className="flex flex-1 flex-col gap-2">
              <div className="skeleton h-4 w-11/12 animate-shimmer rounded" />
              <div className="skeleton h-4 w-4/5 animate-shimmer rounded" />
              <div className="skeleton h-4 w-3/5 animate-shimmer rounded" />
            </div>
          </div>
          <div className="skeleton ml-auto h-10 w-1/3 animate-shimmer rounded-3xl" />
        </div>
      </div>
    </ChatFrame>
  );
}

// ---- Scroll -----------------------------------------------------------------------

/** Keeps the message column pinned to the newest message unless the reader scrolled up. */
function useAutoScroll(trigger: unknown) {
  const ref = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const [atBottom, setAtBottom] = useState(true);
  const onScroll = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    const near = el.scrollHeight - el.scrollTop - el.clientHeight < 96;
    stick.current = near;
    setAtBottom(near);
  }, []);
  const scrollToBottom = useCallback((smooth = true) => {
    const el = ref.current;
    if (!el) return;
    stick.current = true;
    el.scrollTo({ top: el.scrollHeight, behavior: smooth ? 'smooth' : 'auto' });
  }, []);
  useEffect(() => {
    scrollToBottom(false);
  }, [scrollToBottom]);
  useEffect(() => {
    if (stick.current) scrollToBottom(true);
  }, [trigger, scrollToBottom]);
  return { ref, onScroll, atBottom, scrollToBottom };
}

// ---- Pieces -----------------------------------------------------------------------

function AssistantAvatar() {
  return <LogoMark className="mt-0.5 h-8 w-8 rounded-[0.6rem] shadow-none" />;
}

function TypingIndicator() {
  return (
    <div className="flex items-start gap-3" role="status" aria-live="polite">
      <AssistantAvatar />
      <div className="flex h-10 items-center gap-1.5 rounded-2xl rounded-tl-md bg-surface px-4">
        <span className="sr-only">ZUILT is thinking…</span>
        {[0, 160, 320].map((delay) => (
          <span
            key={delay}
            aria-hidden
            className="h-2 w-2 animate-bounce rounded-full bg-brand-400"
            style={{ animationDelay: `${delay}ms` }}
          />
        ))}
      </div>
    </div>
  );
}

function UserBubble({ children, caption }: { children: ReactNode; caption?: ReactNode }) {
  return (
    <div className="flex flex-col items-end gap-1">
      <p className="sr-only">You said:</p>
      <div className="max-w-[85%] whitespace-pre-wrap break-words rounded-3xl rounded-br-lg bg-brand px-4 py-2.5 text-[15px] leading-relaxed text-white shadow-[0_1px_2px_rgb(15_23_42/0.12)] sm:max-w-[75%] sm:text-sm sm:leading-relaxed">
        {children}
      </div>
      {caption ? <p className="px-2 text-[11px] text-subtle">{caption}</p> : null}
    </div>
  );
}

function ChatWelcome({
  onPick,
  prompts,
  disabled,
  heading = 'h2',
  briefing,
  children,
}: {
  onPick: (prompt: string) => void;
  prompts: { title: string; prompt: string }[];
  disabled?: boolean;
  heading?: 'h1' | 'h2';
  briefing?: Briefing | null;
  children?: ReactNode;
}) {
  const Heading = heading;
  return (
    <div className="flex flex-1 flex-col items-center justify-center px-2 py-10 text-center">
      <LogoMark className="h-14 w-14 rounded-2xl" />
      <Heading className="mt-5 text-2xl font-semibold tracking-tight text-ink sm:text-[1.75rem]">
        How can ZUILT help today?
      </Heading>
      <p className="mt-2 max-w-md text-sm leading-relaxed text-muted">
        Your career assistant. It reads your profile, CVs, campaigns and applications, asks only for
        what is missing, and checks with you before changing anything.
      </p>
      {briefing ? <BriefingPanel briefing={briefing} onPick={onPick} disabled={disabled} /> : null}
      {children}
      <ul
        aria-label="Suggested prompts"
        className="mt-8 grid w-full max-w-2xl gap-2.5 sm:grid-cols-2"
      >
        {prompts.map((p) => (
          <li key={p.title}>
            <button
              type="button"
              disabled={disabled}
              onClick={() => onPick(p.prompt)}
              className="group flex h-full w-full flex-col items-start gap-0.5 rounded-2xl border border-line bg-white px-4 py-3 text-left shadow-card transition hover:-translate-y-px hover:border-brand-200 hover:shadow-raised disabled:cursor-not-allowed disabled:opacity-60"
            >
              <span className="flex w-full items-center justify-between gap-2 text-sm font-semibold text-ink">
                {p.title}
                <Icon
                  name="arrow-right"
                  className="h-4 w-4 shrink-0 text-subtle transition group-hover:translate-x-0.5 group-hover:text-brand"
                />
              </span>
              <span className="text-xs leading-relaxed text-muted">{p.prompt}</span>
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Sticky composer: auto-growing textarea, Enter to send, Shift+Enter for a new line. */
export function Composer({
  value,
  onChange,
  onSend,
  onStop,
  sending,
  disabled,
  placeholder = 'Message ZUILT…',
  above,
}: {
  value: string;
  onChange: (value: string) => void;
  onSend: () => void;
  onStop?: () => void;
  sending: boolean;
  disabled?: boolean;
  placeholder?: string;
  above?: ReactNode;
}) {
  const ref = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 220)}px`;
  }, [value]);
  const canSend = !sending && !disabled && value.trim().length > 0;
  const nearLimit = value.length > MESSAGE_MAX_CHARS * 0.9;
  return (
    <div className="shrink-0 bg-gradient-to-t from-white via-white to-white/0 px-3 pb-3 pt-2 sm:px-6 sm:pb-5">
      <form
        aria-label="Send a message"
        className="mx-auto w-full max-w-3xl"
        onSubmit={(e: FormEvent<HTMLFormElement>) => {
          e.preventDefault();
          if (canSend) onSend();
        }}
      >
        {above}
        <div className="flex items-end gap-2 rounded-[1.5rem] border border-line-strong bg-white p-2 pl-4 shadow-raised transition focus-within:border-brand focus-within:ring-4 focus-within:ring-brand/15">
          <label htmlFor="agent-message" className="sr-only">
            Message ZUILT
          </label>
          <textarea
            id="agent-message"
            ref={ref}
            rows={1}
            value={value}
            maxLength={MESSAGE_MAX_CHARS}
            disabled={disabled}
            placeholder={placeholder}
            aria-describedby="agent-composer-hint"
            onChange={(e) => onChange(e.target.value)}
            onKeyDown={(e) => {
              const action = composerKeyAction({
                key: e.key,
                shiftKey: e.shiftKey,
                isComposing: e.nativeEvent.isComposing,
              });
              if (action === 'send') {
                e.preventDefault();
                if (canSend) onSend();
              }
            }}
            className="max-h-[220px] min-h-10 flex-1 resize-none border-0 bg-transparent py-2 text-[15px] leading-6 text-ink outline-none placeholder:text-subtle disabled:cursor-not-allowed sm:text-sm sm:leading-6"
          />
          {sending && onStop ? (
            <button
              type="button"
              onClick={onStop}
              aria-label="Stop the reply"
              title="Stop"
              className="grid h-10 w-10 shrink-0 place-items-center rounded-full bg-ink text-white transition hover:bg-slate-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-brand/40 focus-visible:ring-offset-2"
            >
              <Icon name="stop" className="h-4 w-4" />
            </button>
          ) : (
            <button
              type="submit"
              disabled={!canSend}
              aria-label="Send message"
              title="Send (Enter)"
              className="grid h-10 w-10 shrink-0 place-items-center rounded-full bg-brand text-white shadow-glow transition hover:bg-brand-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-brand/40 focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:bg-slate-200 disabled:text-slate-400 disabled:shadow-none"
            >
              <Icon name="arrow-up" className="h-5 w-5" />
            </button>
          )}
        </div>
        <p
          id="agent-composer-hint"
          className="mt-2 flex items-center justify-between gap-3 px-3 text-[11px] text-subtle"
        >
          <span className="hidden sm:inline">Enter to send · Shift + Enter for a new line</span>
          <span className="sm:text-right">
            {nearLimit
              ? `${value.length.toLocaleString('en-US')} / ${MESSAGE_MAX_CHARS.toLocaleString('en-US')} characters`
              : 'ZUILT asks before changing anything (unless a campaign is on Autopilot) and sends nothing without approval.'}
          </span>
        </p>
      </form>
    </div>
  );
}

function JumpToLatest({ onClick }: { onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label="Scroll to the latest message"
      className="absolute bottom-3 left-1/2 z-10 grid h-9 w-9 -translate-x-1/2 place-items-center rounded-full border border-line bg-white text-ink shadow-raised transition hover:bg-surface"
    >
      <Icon name="arrow-down" className="h-4 w-4" />
    </button>
  );
}

// ---- New chat (/app/agent) ------------------------------------------------------

/**
 * The agent page: an empty chat. The first message creates the conversation at the
 * chosen scope (profile, or one campaign), sends the message, then opens the thread.
 */
export function AgentHome({
  workspaceId,
  campaigns,
  defaultCampaignId,
  aiConfigured,
  briefing = null,
}: {
  workspaceId: string;
  campaigns: { id: string; name: string }[];
  defaultCampaignId?: string | null;
  aiConfigured: boolean;
  briefing?: Briefing | null;
}) {
  const router = useRouter();
  const [scope, setScope] = useState(defaultCampaignId ?? '');
  const [draft, setDraft] = useState('');
  const [pending, setPending] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [thread, setThread] = useState<AgentDetail | null>(null);
  const scroll = useAutoScroll(pending);
  const ws = `/api/workspaces/${workspaceId}`;

  /**
   * The first message creates the conversation at the chosen scope, then opens its
   * thread, which sends the message and streams the reply there.
   */
  async function send(text: string = draft) {
    if (!text.trim() || pending) return;
    setPending(text);
    setDraft('');
    setError(null);
    const res = await api<{ conversation: ConversationView }>(`${ws}/agent/conversations`, {
      body: scope ? { campaignId: scope } : {},
    });
    if (!res.ok) {
      setPending(null);
      setDraft(text);
      setError(firstError(res) ?? res.error.message);
      return;
    }
    const id = res.data.conversation.id;
    try {
      window.sessionStorage.setItem(FIRST_MESSAGE_KEY(id), text);
    } catch {
      // storage unavailable: the thread opens empty and the draft is lost, so keep it here
      setPending(null);
      setDraft(text);
      setError('Your browser blocked local storage, so the message could not be handed over.');
      return;
    }
    // Open the thread right here instead of navigating: a page change shows the loading
    // screen and drops the reply as it starts. The URL still moves to the thread.
    const opened = await api<AgentDetail>(`${ws}/agent/conversations/${id}`);
    if (!opened.ok) {
      router.push(`/app/agent/${id}` as Route);
      return;
    }
    window.history.replaceState(null, '', `/app/agent/${id}`);
    setThread({
      ...opened.data,
      assessment: {
        requirements: opened.data.assessment.requirements,
        blocked: opened.data.assessment.blocked,
      },
    });
  }

  if (thread) return <AgentChat workspaceId={workspaceId} initial={thread} />;

  const campaignName = campaigns.find((c) => c.id === scope)?.name;
  // The briefing is for the whole workspace; a chosen campaign narrows the chat, not it.
  const shownBriefing = scope ? null : briefing;

  return (
    <ChatFrame
      header={
        <ChatTitle
          title="New chat"
          subtitle={
            campaignName
              ? `Campaign: ${campaignName} · only you can see this`
              : 'Only you can see this'
          }
        />
      }
    >
      <div ref={scroll.ref} onScroll={scroll.onScroll} className="flex-1 overflow-y-auto">
        <div className="mx-auto flex min-h-full w-full max-w-3xl flex-col px-4 py-6 sm:px-6">
          {pending === null ? (
            <ChatWelcome
              prompts={scope ? CAMPAIGN_PROMPTS : SUGGESTED_PROMPTS}
              onPick={(p) => send(p)}
              briefing={shownBriefing}
            >
              {!aiConfigured ? (
                <div className="mt-5 w-full max-w-xl text-left">
                  <Alert tone="info">{AI_NOT_CONFIGURED_COPY}</Alert>
                </div>
              ) : null}
            </ChatWelcome>
          ) : (
            <div
              role="log"
              aria-label="Conversation"
              aria-live="polite"
              className="flex flex-col gap-6"
            >
              <UserBubble>{pending}</UserBubble>
              <TypingIndicator />
            </div>
          )}
        </div>
      </div>
      <Composer
        value={draft}
        onChange={setDraft}
        onSend={() => send()}
        sending={pending !== null}
        placeholder={campaignName ? `Ask about ${campaignName}…` : 'Message ZUILT…'}
        above={
          <>
            {error ? (
              <div className="mb-2">
                <Alert>{error}</Alert>
              </div>
            ) : null}
            <div className="mb-2 flex flex-wrap items-center gap-2 px-1">
              <label htmlFor="agent-scope" className="text-xs font-medium text-muted">
                About
              </label>
              <select
                id="agent-scope"
                value={scope}
                disabled={pending !== null}
                onChange={(e) => setScope(e.target.value)}
                className="h-8 max-w-[16rem] truncate rounded-full border border-line bg-surface px-3 text-xs font-medium text-ink outline-none transition hover:border-line-strong focus:border-brand focus:ring-4 focus:ring-brand/15"
              >
                <option value="">My profile and workspace</option>
                {campaigns.map((c) => (
                  <option key={c.id} value={c.id}>
                    Campaign: {c.name}
                  </option>
                ))}
              </select>
              <span className="hidden text-[11px] text-subtle sm:inline">
                {scope
                  ? 'ZUILT works only on this campaign here.'
                  : 'ZUILT can see your profile, CVs and every campaign.'}
              </span>
            </div>
          </>
        }
      />
    </ChatFrame>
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
      <div className="rounded-xl border border-line bg-surface px-3 py-2 text-xs text-muted">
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
      className="flex flex-col gap-2 rounded-2xl border border-brand-200 bg-brand-50/50 p-4"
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

// ---- Thread (/app/agent/[id]) --------------------------------------------------

export function AgentChat({ workspaceId, initial }: { workspaceId: string; initial: AgentDetail }) {
  const router = useRouter();
  const [detail, setDetail] = useState(initial);
  const [error, setError] = useState<string | null>(null);
  const [live, setLive] = useState<LiveReply | null>(null);
  const [draft, setDraft] = useState('');
  const [detailsOpen, setDetailsOpen] = useState(false);
  const abortRef = useRef<AbortController | null>(null);
  const c = detail.conversation;
  const base = `/api/workspaces/${workspaceId}/agent/conversations/${c.id}`;
  const readOnly = c.campaign?.status === 'archived';
  const sending = live !== null && !live.done;
  const scroll = useAutoScroll(
    `${detail.messages.length}:${live?.text.length ?? 0}:${live?.tools.length ?? 0}:${live?.actions.length ?? 0}`,
  );

  const refresh = useCallback(async () => {
    const res = await api<AgentDetail>(base);
    if (res.ok) setDetail(res.data);
    return res.ok;
  }, [base]);

  // Background specialists report progress, and a reply may still be running on the
  // server (page opened mid-reply): refresh while either is true.
  const workOpen = detail.executions.some(isOpen) || (detail.running === true && !sending);
  useEffect(() => {
    if (!workOpen) return;
    const timer = setInterval(() => void refresh(), 4_000);
    return () => clearInterval(timer);
  }, [workOpen, refresh]);

  async function send(text: string = draft) {
    if (!text.trim() || sending || readOnly) return;
    setDraft('');
    setError(null);
    setLive(emptyLive(text));
    scroll.scrollToBottom();
    const abort = new AbortController();
    abortRef.current = abort;
    let started = false;
    const outcome = await streamApi(
      `${base}/messages/stream`,
      { content: text },
      {
        signal: abort.signal,
        onEvent: (event) => {
          if (event.event === 'start') started = true;
          if (event.event === 'error') {
            setError(
              String((event.data as { message?: unknown }).message ?? 'Something went wrong.'),
            );
          }
          setLive((current) => (current ? applyStreamEvent(current, event) : current));
        },
      },
    );
    abortRef.current = null;
    if (!outcome.ok && 'fallback' in outcome) {
      // Streaming is not available from here: the same turn, answered in one go.
      const res = await api<AgentDetail>(`${base}/messages`, { body: { content: text } });
      setLive(null);
      if (!res.ok) {
        setDraft(text);
        setError(firstError(res) ?? res.error.message);
        return;
      }
      setDetail(res.data);
      return;
    }
    if (!outcome.ok && 'error' in outcome) {
      setLive(null);
      setDraft(text);
      setError(firstError(outcome) ?? outcome.error.message);
      return;
    }
    if (!outcome.ok && 'interrupted' in outcome) {
      setError('The connection dropped, so the reply stopped. What was written so far is kept.');
    }
    if (!started) setDraft(text);
    await refresh();
    setLive(null);
  }

  // A first message handed over by the agent page (new chat) is sent once, on arrival.
  const handedOver = useRef(false);
  useEffect(() => {
    if (handedOver.current) return;
    handedOver.current = true;
    let first: string | null = null;
    try {
      first = window.sessionStorage.getItem(FIRST_MESSAGE_KEY(c.id));
      window.sessionStorage.removeItem(FIRST_MESSAGE_KEY(c.id));
    } catch {
      first = null;
    }
    if (first && initial.messages.length === 0) void send(first);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once, on mount
  }, []);

  /** Stop: cancel on the server and stop reading; what was written so far is kept. */
  function stop() {
    void api(`${base}/cancel`, { body: {} });
    abortRef.current?.abort();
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
  const actionsById = new Map(detail.actions.map((a) => [a.id, a]));
  const memoriesById = new Map(detail.memories.map((m) => [m.id, m]));
  const attached = new Set(
    detail.messages.flatMap((m) =>
      Array.isArray(m.payload.actionIds) ? (m.payload.actionIds as string[]) : [],
    ),
  );
  // Proposals from a stopped or failed turn are not on any message; show them at the end.
  const loose = detail.actions.filter((a) => !attached.has(a.id));
  const idsOf = (m: MessageView, key: 'actionIds' | 'memoryIds') =>
    Array.isArray(m.payload[key]) ? (m.payload[key] as string[]) : [];
  const onChanged = () => void refresh();

  const questionsFor = (messageId: string) =>
    detail.clarifications.filter((q) => q.askedInMessageId === messageId);
  const suggestionsFor = (messageId: string) =>
    detail.suggestions.filter((s) => s.messageId === messageId);
  const openChecks = detail.assessment.requirements.filter((r) => r.status !== 'satisfied').length;
  const newChatHref = (
    c.campaign && !readOnly ? `/app/agent?campaign=${c.campaign.id}` : '/app/agent'
  ) as Route;
  const empty = detail.messages.length === 0 && live === null;

  return (
    <ChatFrame
      header={
        <>
          <ChatTitle
            title={c.title ?? 'New conversation'}
            subtitle={`${c.campaign ? `Campaign: ${c.campaign.name}` : 'Profile and workspace'} · only you can see this`}
          />
          <div className="flex shrink-0 items-center gap-1.5">
            <Button
              variant="ghost"
              size="sm"
              onClick={() => setDetailsOpen(true)}
              aria-label={`Conversation details${openChecks > 0 ? `, ${openChecks} check${openChecks === 1 ? '' : 's'} need attention` : ''}`}
              aria-haspopup="dialog"
            >
              <Icon name="sliders" className="h-4 w-4" />
              <span className="hidden sm:inline">Details</span>
              {openChecks > 0 ? (
                <span
                  aria-hidden
                  className="grid h-5 min-w-5 place-items-center rounded-full bg-amber-100 px-1 text-[11px] font-semibold text-amber-800"
                >
                  {openChecks}
                </span>
              ) : null}
            </Button>
            <ButtonLink href={newChatHref} variant="secondary" size="sm" aria-label="New chat">
              <Icon name="plus" className="h-4 w-4" />
              <span className="hidden sm:inline">New chat</span>
            </ButtonLink>
          </div>
        </>
      }
    >
      <div ref={scroll.ref} onScroll={scroll.onScroll} className="flex-1 overflow-y-auto">
        <div className="mx-auto flex min-h-full w-full max-w-3xl flex-col gap-4 px-4 py-6 sm:px-6">
          {!detail.aiConfigured ? <Alert tone="info">{AI_NOT_CONFIGURED_COPY}</Alert> : null}
          {readOnly ? (
            <Alert tone="info">This campaign is archived, so this conversation is read-only.</Alert>
          ) : null}
          {empty ? (
            <ChatWelcome
              prompts={c.campaign ? CAMPAIGN_PROMPTS : SUGGESTED_PROMPTS}
              disabled={readOnly}
              onPick={(p) => send(p)}
            />
          ) : (
            <div role="log" aria-label="Conversation" aria-live="polite">
              <ol className="flex flex-col gap-7">
                {detail.messages.map((m) => (
                  <li key={m.id}>
                    {m.role === 'user' ? (
                      <UserBubble>{m.content}</UserBubble>
                    ) : (
                      <AssistantMessage m={m} executions={detail.executions}>
                        {questionsFor(m.id).map((q) => (
                          <ClarificationCard
                            key={q.id}
                            q={q}
                            onAnswer={answer}
                            onDismiss={dismiss}
                          />
                        ))}
                        {suggestionsFor(m.id).length > 0 ? (
                          <div className="rounded-2xl border border-amber-200 bg-amber-50/50 px-4 py-1">
                            <p className="pt-2.5 text-xs font-semibold text-amber-900">
                              Suggested from what you said — saved to{' '}
                              {c.campaign ? 'this campaign' : 'your profile review queue'} as
                              unverified
                            </p>
                            <ul className="divide-y divide-amber-100">
                              {suggestionsFor(m.id).map((s) => (
                                <SuggestionRow
                                  key={s.id}
                                  s={s}
                                  workspaceId={workspaceId}
                                  campaignId={c.campaign?.id ?? null}
                                  onChanged={onChanged}
                                />
                              ))}
                            </ul>
                          </div>
                        ) : null}
                        {idsOf(m, 'memoryIds').map((id) => (
                          <MemoryChip
                            key={id}
                            id={id}
                            memory={memoriesById.get(id) ?? null}
                            workspaceId={workspaceId}
                            onChanged={onChanged}
                          />
                        ))}
                        {idsOf(m, 'actionIds').map((id) => {
                          const action = actionsById.get(id);
                          return action ? (
                            <ActionCard
                              key={id}
                              action={action}
                              workspaceId={workspaceId}
                              onChanged={onChanged}
                            />
                          ) : null;
                        })}
                      </AssistantMessage>
                    )}
                  </li>
                ))}
                {loose.length > 0 && live === null ? (
                  <li className="flex flex-col gap-3 pl-11">
                    {loose.map((a) => (
                      <ActionCard
                        key={a.id}
                        action={a}
                        workspaceId={workspaceId}
                        onChanged={onChanged}
                      />
                    ))}
                  </li>
                ) : null}
                {live !== null ? (
                  <>
                    <li>
                      <UserBubble>{live.userText}</UserBubble>
                    </li>
                    <li>
                      <LiveAssistantReply live={live} workspaceId={workspaceId} />
                    </li>
                  </>
                ) : null}
                {detail.running && live === null ? (
                  <li>
                    <TypingIndicator />
                  </li>
                ) : null}
              </ol>
            </div>
          )}
        </div>
      </div>
      {!scroll.atBottom && !empty ? <JumpToLatest onClick={() => scroll.scrollToBottom()} /> : null}
      {!readOnly ? (
        <Composer
          value={draft}
          onChange={setDraft}
          onSend={() => send()}
          onStop={stop}
          sending={sending}
          placeholder="Reply to ZUILT…"
          above={
            error ? (
              <div className="mb-2">
                <Alert>{error}</Alert>
              </div>
            ) : null
          }
        />
      ) : null}
      <ConversationDetails
        open={detailsOpen}
        onClose={() => setDetailsOpen(false)}
        workspaceId={workspaceId}
        conversation={c}
        requirements={detail.assessment.requirements}
        onRenamed={() => {
          setDetailsOpen(false);
          router.refresh();
          void refresh();
        }}
      />
    </ChatFrame>
  );
}

/** The reply being written right now: what ZUILT is looking at, the text so far, cards. */
function LiveAssistantReply({ live, workspaceId }: { live: LiveReply; workspaceId: string }) {
  const nothingYet = live.text.length === 0 && live.tools.length === 0 && live.actions.length === 0;
  if (nothingYet) return <TypingIndicator />;
  return (
    <div className="flex items-start gap-3" aria-busy={!live.done}>
      <AssistantAvatar />
      <div className="flex min-w-0 flex-1 flex-col gap-3">
        <div>
          <p className="mb-1 text-xs font-semibold text-muted">ZUILT assistant</p>
          <ToolActivity tools={live.tools} />
          {live.text ? (
            <div className="text-[15px] leading-relaxed text-ink sm:text-sm sm:leading-relaxed">
              <ChatMarkdown content={live.text} />
              {!live.done ? (
                <span
                  aria-hidden
                  className="ml-0.5 inline-block h-4 w-1.5 animate-pulse rounded-sm bg-brand-400 align-middle"
                />
              ) : null}
            </div>
          ) : null}
        </div>
        {live.memories.map((m) => (
          <MemoryChip
            key={m.id}
            id={m.id}
            memory={m}
            workspaceId={workspaceId}
            onChanged={() => {}}
          />
        ))}
        {live.actions.map((a) => (
          <ActionCard key={a.id} action={a} workspaceId={workspaceId} onChanged={() => {}} />
        ))}
      </div>
    </div>
  );
}

function AssistantMessage({
  m,
  executions,
  children,
}: {
  m: MessageView;
  executions: AgentExecutionView[];
  children?: ReactNode;
}) {
  return (
    <div className="flex items-start gap-3">
      <AssistantAvatar />
      <div className="flex min-w-0 flex-1 flex-col gap-3">
        <div>
          <p className="mb-1 text-xs font-semibold text-muted">{authorLabel(m)}</p>
          <div
            className={cx(
              'text-[15px] leading-relaxed text-ink sm:text-sm sm:leading-relaxed',
              m.kind === 'notice' &&
                'rounded-2xl border border-line bg-surface px-4 py-3 text-slate-700',
            )}
          >
            <ChatMarkdown content={m.content} />
            {m.payload.stopped === true && m.kind === 'reply' ? (
              <p className="mt-1 text-xs text-subtle">Stopped</p>
            ) : null}
            <RemovedClaimsNote
              claims={
                Array.isArray(m.payload.removedClaims)
                  ? (m.payload.removedClaims as RemovedClaim[])
                  : []
              }
            />
            <References payload={m.payload} />
            <ExecutionProgress payload={m.payload} executions={executions} />
          </div>
        </div>
        {children}
      </div>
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

function ConversationDetails({
  open,
  onClose,
  workspaceId,
  conversation,
  requirements,
  onRenamed,
}: {
  open: boolean;
  onClose: () => void;
  workspaceId: string;
  conversation: ConversationView;
  requirements: Requirement[];
  onRenamed: () => void;
}) {
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const base = `/api/workspaces/${workspaceId}/agent/conversations/${conversation.id}`;
  async function rename(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const title = String(new FormData(event.currentTarget).get('title') ?? '');
    setBusy(true);
    const res = await api(base, { method: 'PATCH', body: { title } });
    setBusy(false);
    if (!res.ok) return setError(firstError(res));
    setError(null);
    onRenamed();
  }
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="Conversation details"
      description="Only you can see this conversation."
      footer={
        <Button variant="secondary" onClick={onClose}>
          Close
        </Button>
      }
    >
      <div className="flex max-h-[60vh] flex-col gap-6 overflow-y-auto pr-1">
        <section aria-labelledby="agent-checks-title">
          <div className="flex items-center justify-between gap-2">
            <h3 id="agent-checks-title" className="text-sm font-semibold text-ink">
              What ZUILT checked
            </h3>
            <Badge
              tone={requirements.some((r) => r.status !== 'satisfied') ? 'warning' : 'success'}
            >
              {requirements.filter((r) => r.status === 'satisfied').length}/{requirements.length} OK
            </Badge>
          </div>
          <p className="mb-3 mt-1 text-xs text-muted">
            ZUILT’s own rules, using{' '}
            {conversation.campaign ? (
              <Link
                className="font-semibold text-brand"
                href={`/app/campaigns/${conversation.campaign.id}` as Route}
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
          <RequirementList requirements={requirements} />
        </section>
        <section className="border-t border-line pt-5">
          <form onSubmit={rename} className="flex flex-col gap-2">
            <label htmlFor="agent-title" className="text-sm font-semibold text-ink">
              Conversation title
            </label>
            <div className="flex gap-2">
              <input
                id="agent-title"
                name="title"
                defaultValue={conversation.title ?? ''}
                maxLength={120}
                className={inputClass}
              />
              <Button type="submit" variant="secondary" disabled={busy}>
                Rename
              </Button>
            </div>
          </form>
          <Button
            variant="ghost"
            size="sm"
            className="mt-4 text-red-600 hover:bg-red-50 hover:text-red-700"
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
          {error ? (
            <div className="mt-3">
              <Alert>{error}</Alert>
            </div>
          ) : null}
        </section>
      </div>
    </Dialog>
  );
}
