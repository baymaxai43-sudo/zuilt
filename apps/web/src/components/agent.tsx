'use client';

import {
  Component,
  useCallback,
  useEffect,
  useRef,
  useState,
  type DragEvent,
  type FormEvent,
  type ReactNode,
} from 'react';
import { MESSAGE_MAX_CHARS } from '@zuilt/agent/model';
import type {
  ActionView,
  Assessment,
  ConversationDetail,
  ConversationView,
  MessageView,
} from '@zuilt/agent';
import { api, firstError, streamApi } from '@/lib/client/api';
import { attachCv, attachedCvMessage, CV_ACCEPT, cvFileProblem } from '@/lib/client/cv-upload';
import { ActionCard, applyStreamEvent, emptyLive, type LiveReply } from './agent-assistant';
import { EmailDraftCard, pendingOutreachItems } from './email-draft-card';
import { ChatMarkdown } from './chat-markdown';
import { announceChatsChanged } from './recent-chats';
import { Button, Icon, Spinner } from './ui';

/**
 * The chat: the whole product in one place. The member writes what they want; the
 * assistant answers in the same thread. Only messages are shown, plus a confirm card when
 * an action needs their OK and one quiet status line while a reply is being written.
 * Every read and write goes through the API, which re-checks access.
 */

export type AgentDetail = ConversationDetail & {
  /** Rule checks; the chat no longer shows them (kept for API compatibility). */
  assessment?: Pick<Assessment, 'requirements' | 'blocked'>;
  aiConfigured: boolean;
  /** Confirm cards and Autopilot results proposed in this conversation. */
  actions: ActionView[];
  memories?: unknown[];
  /** A reply is being written on the server right now (e.g. the page was reloaded). */
  running?: boolean;
};

/** Starter prompts on an empty chat; one click sends it. */
export const SUGGESTED_PROMPTS: { title: string; prompt: string }[] = [
  { title: 'Find remote jobs', prompt: 'Find remote jobs that fit my experience.' },
  {
    title: 'Find local businesses',
    prompt: 'Find local businesses near me that could use my skills.',
  },
  { title: 'What fits my CV?', prompt: 'Look at my CV and tell me which roles fit me best.' },
  {
    title: 'Write an outreach email',
    prompt: 'Help me write a short email to a company I want to work for.',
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

/** How often an open thread checks on a reply still being written elsewhere (ms). */
export const RUNNING_POLL_MS = 2_000;

// ---- Scroll -----------------------------------------------------------------------

/** Keeps the message column pinned to the newest message unless the reader scrolled up. */
function useAutoScroll(trigger: unknown) {
  const ref = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const onScroll = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 96;
  }, []);
  const scrollToBottom = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    stick.current = true;
    el.scrollTop = el.scrollHeight;
  }, []);
  useEffect(() => {
    if (stick.current) scrollToBottom();
  }, [trigger, scrollToBottom]);
  return { ref, onScroll, scrollToBottom };
}

// ---- Pieces -----------------------------------------------------------------------

function UserBubble({ children }: { children: ReactNode }) {
  return (
    <div className="flex justify-end">
      <p className="sr-only">You said:</p>
      <div className="glass max-w-[85%] whitespace-pre-wrap break-words rounded-[1.35rem] rounded-br-md px-4 py-2.5 text-[15px] leading-relaxed text-ink">
        {children}
      </div>
    </div>
  );
}

/** One quiet line while a reply is being prepared. */
export function StatusLine({ text }: { text: string }) {
  return (
    <p
      role="status"
      aria-live="polite"
      className="flex w-fit items-center gap-2 rounded-full bg-white/70 px-3 py-1.5 text-sm text-muted"
    >
      <Spinner className="h-3.5 w-3.5" />
      {text}
    </p>
  );
}

function AssistantText({ m }: { m: MessageView }) {
  if (m.kind === 'notice') {
    return <p className="px-1 text-sm text-muted">{m.content}</p>;
  }
  return (
    <div className="reply-card">
      <ChatMarkdown content={m.content} />
      {m.payload.stopped === true ? <p className="mt-1 text-xs text-subtle">Stopped</p> : null}
    </div>
  );
}

/** One message that cannot be drawn must never take the whole thread down. */
export class MessageBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  override state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  override render() {
    return this.state.failed ? (
      <p className="text-sm text-subtle">This message could not be shown.</p>
    ) : (
      this.props.children
    );
  }
}

/** The composer: auto-growing box, Enter to send, Shift+Enter for a new line, Stop. */
export function Composer({
  value,
  onChange,
  onSend,
  onStop,
  sending,
  disabled,
  placeholder = 'Message ZUILT',
  above,
  onAttach,
}: {
  value: string;
  onChange: (value: string) => void;
  onSend: () => void;
  onStop?: () => void;
  sending: boolean;
  disabled?: boolean;
  placeholder?: string;
  above?: ReactNode;
  /** Called with a file the member picked with the attach button (a CV). */
  onAttach?: (file: File) => void;
}) {
  const ref = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 240)}px`;
  }, [value]);
  const canSend = !sending && !disabled && value.trim().length > 0;
  const nearLimit = value.length > MESSAGE_MAX_CHARS * 0.9;
  return (
    <div className="shrink-0 px-3 pb-3 pt-1 sm:px-6 sm:pb-5">
      <form
        aria-label="Send a message"
        className="mx-auto w-full max-w-3xl"
        onSubmit={(e: FormEvent<HTMLFormElement>) => {
          e.preventDefault();
          if (canSend) onSend();
        }}
      >
        {above}
        <div className="composer-pill">
          {onAttach ? <AttachButton onFile={onAttach} disabled={sending || disabled} /> : null}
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
            className="block max-h-[240px] min-h-10 min-w-0 flex-1 resize-none border-0 bg-transparent px-1 py-2 text-[15px] leading-6 text-ink outline-none placeholder:text-muted disabled:cursor-not-allowed"
          />
          {nearLimit ? (
            <span className="mb-2.5 shrink-0 text-[11px] text-muted">
              {`${value.length.toLocaleString('en-US')} / ${MESSAGE_MAX_CHARS.toLocaleString('en-US')}`}
            </span>
          ) : null}
          {sending && onStop ? (
            <button
              type="button"
              onClick={onStop}
              aria-label="Stop the reply"
              title="Stop"
              className="grid h-10 w-10 shrink-0 place-items-center rounded-full bg-ink text-white shadow-[0_6px_16px_-6px_rgb(11_16_32/0.6)] hover:bg-black focus:outline-none focus-visible:ring-2 focus-visible:ring-ink/30 focus-visible:ring-offset-2"
            >
              <Icon name="stop" className="h-3.5 w-3.5" />
            </button>
          ) : (
            <button
              type="submit"
              disabled={!canSend}
              aria-label="Send message"
              title="Send (Enter)"
              className="grid h-10 w-10 shrink-0 place-items-center rounded-full bg-ink text-white shadow-[0_6px_16px_-6px_rgb(11_16_32/0.6)] hover:bg-black focus:outline-none focus-visible:ring-2 focus-visible:ring-ink/30 focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:bg-ink/25 disabled:shadow-none"
            >
              <Icon name="arrow-up" className="h-4 w-4" />
            </button>
          )}
        </div>
      </form>
    </div>
  );
}

/** The paperclip: pick a CV (PDF or DOCX) to attach. */
function AttachButton({ onFile, disabled }: { onFile: (file: File) => void; disabled?: boolean }) {
  const input = useRef<HTMLInputElement>(null);
  return (
    <>
      <input
        ref={input}
        type="file"
        accept={CV_ACCEPT}
        className="sr-only"
        tabIndex={-1}
        aria-hidden
        onChange={(e) => {
          const file = e.target.files?.[0];
          e.target.value = '';
          if (file) onFile(file);
        }}
      />
      <button
        type="button"
        disabled={disabled}
        onClick={() => input.current?.click()}
        aria-label="Attach your CV (PDF or Word)"
        title="Attach your CV (PDF or Word)"
        className="grid h-10 w-10 shrink-0 place-items-center rounded-full bg-white/70 text-ink ring-1 ring-black/5 hover:bg-white focus:outline-none focus-visible:ring-2 focus-visible:ring-ink/30 disabled:cursor-not-allowed disabled:opacity-50"
      >
        <Icon name="paperclip" className="h-5 w-5" />
      </button>
    </>
  );
}

/** Drop a CV anywhere on the chat to attach it. */
function useFileDrop(onFile: (file: File) => void, enabled: boolean) {
  const [over, setOver] = useState(false);
  const has = (e: DragEvent) => enabled && Array.from(e.dataTransfer.types).includes('Files');
  return {
    over,
    handlers: {
      onDragOver: (e: DragEvent) => {
        if (!has(e)) return;
        e.preventDefault();
        setOver(true);
      },
      onDragLeave: (e: DragEvent) => {
        if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
        setOver(false);
      },
      onDrop: (e: DragEvent) => {
        if (!has(e)) return;
        e.preventDefault();
        setOver(false);
        const file = e.dataTransfer.files[0];
        if (file) onFile(file);
      },
    },
  };
}

function ErrorLine({ children }: { children: ReactNode }) {
  return (
    <p role="alert" className="mb-2 rounded-2xl bg-white/85 px-3 py-2 text-sm text-red-700 shadow-card">
      {children}
    </p>
  );
}

function EmptyState({ onPick, disabled }: { onPick: (p: string) => void; disabled?: boolean }) {
  return (
    <div className="flex flex-1 flex-col items-center justify-center py-10 text-center">
      <h1 className="text-2xl font-semibold tracking-tight text-ink">What are you looking for?</h1>
      <p className="mt-2 max-w-md text-sm text-muted">
        Tell ZUILT the work you want. It searches, drafts and reports back here.
      </p>
      <ul
        aria-label="Suggested prompts"
        className="mt-8 grid w-full max-w-2xl gap-2 sm:grid-cols-2"
      >
        {SUGGESTED_PROMPTS.map((p) => (
          <li key={p.title}>
            <button
              type="button"
              disabled={disabled}
              onClick={() => onPick(p.prompt)}
              className="glass h-full w-full rounded-[1.25rem] px-4 py-3 text-left transition hover:bg-white/85 focus:outline-none focus-visible:ring-2 focus-visible:ring-ink/30 disabled:cursor-not-allowed disabled:opacity-60"
            >
              <span className="block text-sm font-medium text-ink">{p.title}</span>
              <span className="mt-0.5 block text-xs text-muted">{p.prompt}</span>
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}

// ---- New chat (/app/agent) ------------------------------------------------------

/**
 * An empty chat. The first message creates the conversation and the thread takes over
 * right here (no page change, so nothing flashes and the reply streams in place); the
 * address bar moves to the thread so a reload reopens it.
 */
export function AgentHome({ workspaceId }: { workspaceId: string }) {
  const [draft, setDraft] = useState('');
  const [pending, setPending] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [thread, setThread] = useState<{
    detail: AgentDetail;
    first: string | null;
    file: File | null;
  } | null>(null);

  async function create(): Promise<ConversationView | null> {
    const res = await api<{ conversation: ConversationView }>(
      `/api/workspaces/${workspaceId}/agent/conversations`,
      { body: {} },
    );
    if (!res.ok) {
      setError(firstError(res) ?? res.error.message);
      return null;
    }
    return res.data.conversation;
  }

  function open(conversation: ConversationView, first: string | null, file: File | null = null) {
    window.history.replaceState(null, '', `/app/agent/${conversation.id}`);
    announceChatsChanged();
    setThread({ detail: emptyDetail(conversation), first, file });
  }

  /** A CV attached to an empty chat starts the chat with it. */
  async function attach(file: File) {
    if (pending) return;
    const problem = cvFileProblem(file);
    if (problem) return setError(problem);
    setPending(`📎 ${file.name}`);
    setError(null);
    const conversation = await create();
    if (!conversation) return setPending(null);
    open(conversation, null, file);
  }
  const drop = useFileDrop((f) => void attach(f), pending === null);

  async function send(text: string = draft) {
    if (!text.trim() || pending) return;
    setPending(text);
    setDraft('');
    setError(null);
    const conversation = await create();
    if (!conversation) {
      setPending(null);
      setDraft(text);
      return;
    }
    open(conversation, text);
  }

  if (thread) {
    return (
      <AgentChat
        workspaceId={workspaceId}
        initial={thread.detail}
        firstMessage={thread.first}
        firstFile={thread.file}
      />
    );
  }

  return (
    <ChatColumn
      composer={
        <Composer
          value={draft}
          onChange={setDraft}
          onSend={() => send()}
          sending={pending !== null}
          above={error ? <ErrorLine>{error}</ErrorLine> : null}
          onAttach={(f) => void attach(f)}
        />
      }
      drop={drop}
    >
      {pending === null ? (
        <EmptyState onPick={(p) => send(p)} />
      ) : (
        <ol className="flex flex-col gap-6" aria-label="Conversation">
          <li>
            <UserBubble>{pending}</UserBubble>
          </li>
          <li>
            <StatusLine text="Starting…" />
          </li>
        </ol>
      )}
    </ChatColumn>
  );
}

/** A just-created conversation, before anything was said in it. */
export function emptyDetail(conversation: ConversationView): AgentDetail {
  return {
    conversation,
    messages: [],
    clarifications: [],
    suggestions: [],
    executions: [],
    actions: [],
    memories: [],
    aiConfigured: true,
    running: false,
  };
}

/** The scrolling message column and the composer under it. */
function ChatColumn({
  children,
  composer,
  scroll,
  drop,
}: {
  children: ReactNode;
  composer: ReactNode;
  scroll?: ReturnType<typeof useAutoScroll>;
  drop?: ReturnType<typeof useFileDrop>;
}) {
  return (
    <div
      className={
        drop?.over
          ? 'relative flex min-h-0 flex-1 flex-col bg-white/30 outline-2 -outline-offset-8 outline-dashed outline-ink/25'
          : 'relative flex min-h-0 flex-1 flex-col'
      }
      {...drop?.handlers}
    >
      {drop?.over ? (
        <p className="pointer-events-none absolute inset-x-0 top-6 z-10 mx-auto w-fit rounded-full bg-white/90 px-4 py-1.5 text-center text-sm font-medium text-ink shadow-card">
          Drop your CV to attach it
        </p>
      ) : null}
      <div ref={scroll?.ref} onScroll={scroll?.onScroll} className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex min-h-full w-full max-w-3xl flex-col px-4 py-6 sm:px-6">
          {children}
        </div>
      </div>
      {composer}
    </div>
  );
}

// ---- Thread (/app/agent/[id]) ---------------------------------------------------

export function AgentChat({
  workspaceId,
  initial,
  firstMessage = null,
  firstFile = null,
}: {
  workspaceId: string;
  initial: AgentDetail;
  /** Sent once on mount (a new chat's first message). */
  firstMessage?: string | null;
  /** Attached once on mount (a new chat started by attaching a CV). */
  firstFile?: File | null;
}) {
  const [detail, setDetail] = useState(initial);
  const [error, setError] = useState<string | null>(null);
  const [live, setLive] = useState<LiveReply | null>(null);
  const [draft, setDraft] = useState('');
  const abortRef = useRef<AbortController | null>(null);
  const c = detail.conversation;
  const base = `/api/workspaces/${workspaceId}/agent/conversations/${c.id}`;
  const readOnly = c.campaign?.status === 'archived';
  const [uploading, setUploading] = useState<{ name: string; step: string } | null>(null);
  const sending = (live !== null && !live.done) || uploading !== null;
  const scroll = useAutoScroll(
    `${detail.messages.length}:${live?.text.length ?? 0}:${live?.actions.length ?? 0}:${live?.status ?? ''}`,
  );

  const refresh = useCallback(async () => {
    const res = await api<AgentDetail>(base);
    if (res.ok) setDetail(res.data);
    return res.ok;
  }, [base]);

  // Opened while a reply is still being written (reload, another tab): it keeps going on
  // the server; check until it is saved, then show it.
  const waitingElsewhere = detail.running === true && !sending;
  useEffect(() => {
    if (!waitingElsewhere) return;
    const timer = setInterval(() => void refresh(), RUNNING_POLL_MS);
    return () => clearInterval(timer);
  }, [waitingElsewhere, refresh]);

  async function send(text: string = draft) {
    if (!text.trim() || (live !== null && !live.done) || readOnly) return;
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
      announceChatsChanged();
      return;
    }
    if (!outcome.ok && 'error' in outcome) {
      setLive(null);
      setDraft(text);
      setError(firstError(outcome) ?? outcome.error.message);
      return;
    }
    if (!outcome.ok && 'interrupted' in outcome) {
      // The reply keeps going on the server; the thread picks it up below.
      setError('The connection dropped. The reply continues and will appear here.');
    }
    if (!started) setDraft(text);
    await refresh();
    setLive(null);
    announceChatsChanged();
  }

  /**
   * Attach a CV: upload, read it into the profile (no review step), then tell the
   * assistant, which answers with a short profile summary and a search plan.
   */
  async function attach(file: File) {
    if (sending || readOnly) return;
    const problem = cvFileProblem(file);
    if (problem) return setError(problem);
    setError(null);
    setUploading({ name: file.name, step: 'Uploading your CV…' });
    scroll.scrollToBottom();
    const result = await attachCv(workspaceId, file, (step) =>
      setUploading({ name: file.name, step }),
    );
    setUploading(null);
    if (!result.ok) {
      setError(result.message);
      return;
    }
    await send(attachedCvMessage(file.name, result.used));
  }
  const drop = useFileDrop((f) => void attach(f), !sending && !readOnly);

  const sentFirst = useRef(false);
  useEffect(() => {
    if (sentFirst.current) return;
    sentFirst.current = true;
    if (firstFile) void attach(firstFile);
    else if (firstMessage) void send(firstMessage);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once, on mount
  }, []);

  /** Stop: cancel on the server and stop reading; what was written so far is kept. */
  function stop() {
    void api(`${base}/cancel`, { body: {} });
    abortRef.current?.abort();
  }

  const onChanged = () => void refresh();
  const actionsById = new Map(detail.actions.map((a) => [a.id, a]));
  const idsOf = (m: MessageView) =>
    Array.isArray(m.payload.actionIds) ? (m.payload.actionIds as string[]) : [];
  const attached = new Set(detail.messages.flatMap(idsOf));
  // Actions from a stopped or failed turn are on no message; show them at the end.
  const loose = detail.actions.filter((a) => !attached.has(a.id) && a.status === 'proposed');
  const empty = detail.messages.length === 0 && live === null;

  return (
    <ChatColumn
      scroll={scroll}
      composer={
        readOnly ? (
          <p className="mx-auto mb-5 w-fit rounded-full bg-white/75 px-4 py-2 text-center text-sm text-muted">
            This chat’s campaign is archived, so it is read-only.
          </p>
        ) : (
          <Composer
            value={draft}
            onChange={setDraft}
            onSend={() => send()}
            onStop={stop}
            sending={sending}
            placeholder="Reply to ZUILT"
            above={error ? <ErrorLine>{error}</ErrorLine> : null}
            onAttach={(f) => void attach(f)}
          />
        )
      }
      drop={drop}
    >
      {empty && !detail.running && !uploading ? (
        <EmptyState onPick={(p) => send(p)} disabled={readOnly} />
      ) : (
        <ol className="flex flex-col gap-6" aria-label="Conversation" aria-live="polite">
          {detail.messages.map((m) => (
            <li key={m.id}>
              <MessageBoundary>
                {m.role === 'user' ? (
                  <UserBubble>{m.content}</UserBubble>
                ) : (
                  <div className="flex flex-col gap-3">
                    <AssistantText m={m} />
                    {pendingOutreachItems(m.payload).map((item) => (
                      <EmailDraftCard
                        key={item.approvalId}
                        item={item}
                        workspaceId={workspaceId}
                        onChanged={onChanged}
                      />
                    ))}
                    {idsOf(m).map((id) => {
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
                  </div>
                )}
              </MessageBoundary>
            </li>
          ))}
          {loose.length > 0 && live === null ? (
            <li className="flex flex-col gap-3">
              {loose.map((a) => (
                <ActionCard key={a.id} action={a} workspaceId={workspaceId} onChanged={onChanged} />
              ))}
            </li>
          ) : null}
          {live !== null ? <LiveTurn live={live} workspaceId={workspaceId} /> : null}
          {uploading ? (
            <>
              <li>
                <UserBubble>📎 {uploading.name}</UserBubble>
              </li>
              <li>
                <StatusLine text={uploading.step} />
              </li>
            </>
          ) : null}
          {waitingElsewhere ? (
            <li>
              <StatusLine text="Still writing the reply…" />
            </li>
          ) : null}
        </ol>
      )}
    </ChatColumn>
  );
}

/** The member's message and the reply being written right now. */
function LiveTurn({ live, workspaceId }: { live: LiveReply; workspaceId: string }) {
  return (
    <>
      <li>
        <UserBubble>{live.userText}</UserBubble>
      </li>
      <li className="flex flex-col gap-3" aria-busy={!live.done}>
        {live.text ? (
          <div className="reply-card">
            <ChatMarkdown content={live.text} />
          </div>
        ) : live.status ? (
          <StatusLine text={live.status} />
        ) : null}
        {live.actions.map((a) => (
          <ActionCard key={a.id} action={a} workspaceId={workspaceId} onChanged={() => undefined} />
        ))}
      </li>
    </>
  );
}

// ---- A thread the server could not load -----------------------------------------

/**
 * Shown when the server could not read the thread in time (a slow or briefly failing
 * API): the browser loads it instead and offers a retry, so a thread never ends on an
 * error screen.
 */
export function AgentThreadLoader({
  workspaceId,
  conversationId,
}: {
  workspaceId: string;
  conversationId: string;
}) {
  const [detail, setDetail] = useState<AgentDetail | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      for (let i = 0; i < 3 && !cancelled; i++) {
        const res = await api<AgentDetail>(
          `/api/workspaces/${workspaceId}/agent/conversations/${conversationId}`,
        );
        if (cancelled) return;
        if (res.ok) return setDetail(res.data);
        if (res.error.code === 'NOT_FOUND') break;
        await new Promise((r) => setTimeout(r, 800 * (i + 1)));
      }
      if (!cancelled) setFailed(true);
    })();
    return () => {
      cancelled = true;
    };
  }, [workspaceId, conversationId, attempt]);
  if (detail) return <AgentChat workspaceId={workspaceId} initial={detail} />;
  return (
    <div className="flex flex-1 items-center justify-center p-6">
      {failed ? (
        <div className="text-center">
          <p className="text-sm text-muted">This chat could not be opened right now.</p>
          <Button
            variant="secondary"
            size="sm"
            className="mt-3"
            onClick={() => {
              setFailed(false);
              setAttempt((n) => n + 1);
            }}
          >
            Try again
          </Button>
        </div>
      ) : (
        <StatusLine text="Opening chat…" />
      )}
    </div>
  );
}
