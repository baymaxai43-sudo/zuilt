'use client';

import type { Route } from 'next';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { ConversationView } from '@zuilt/agent';
import { api } from '@/lib/client/api';
import { NEW_CHAT_HREF } from '@/lib/navigation';
import { Icon, cx } from './ui';

/**
 * The member's recent chats (newest first), for the sidebar and the mobile menu. Each
 * row is one conversation — and, since campaign = chat, its search. A dot shows the chat's
 * state: green while its search runs (or a reply is being written), grey when paused. A
 * small menu renames or deletes a chat. Loaded in the browser after the page paints, so it
 * never slows the first paint.
 */

export type RecentChat = Pick<ConversationView, 'id' | 'title' | 'messageCount'> & {
  running?: boolean;
  campaign?: ConversationView['campaign'];
};

/** Fired when a chat is created or a reply finishes, so the list reloads. */
export const CHATS_CHANGED_EVENT = 'zuilt:chats-changed';

export function announceChatsChanged() {
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(CHATS_CHANGED_EVENT));
}

/** Chats worth listing: started (at least one message), newest first, at most `max`. */
export function visibleChats(chats: RecentChat[], max = 30): RecentChat[] {
  return chats.filter((c) => c.messageCount > 0 || c.running).slice(0, max);
}

export type ChatState = 'running' | 'paused' | null;

/** The dot a chat shows (pure): a reply being written or an active search → running. */
export function chatState(chat: Pick<RecentChat, 'running' | 'campaign'>): ChatState {
  if (chat.running) return 'running';
  if (chat.campaign?.status === 'active') return 'running';
  if (chat.campaign?.status === 'paused') return 'paused';
  return null;
}

export const CHAT_STATE_COPY: Record<Exclude<ChatState, null>, string> = {
  running: 'Running',
  paused: 'Paused',
};

export function useRecentChats(workspaceId: string, reloadKey: string) {
  const [chats, setChats] = useState<RecentChat[] | null>(null);
  const load = useCallback(async () => {
    const res = await api<{ conversations: RecentChat[] }>(
      `/api/workspaces/${workspaceId}/agent/conversations?limit=40`,
    );
    if (res.ok) setChats(visibleChats(res.data.conversations));
  }, [workspaceId]);
  useEffect(() => {
    void load();
  }, [load, reloadKey]);
  useEffect(() => {
    const on = () => void load();
    window.addEventListener(CHATS_CHANGED_EVENT, on);
    return () => window.removeEventListener(CHATS_CHANGED_EVENT, on);
  }, [load]);
  return chats;
}

function ChatRow({
  chat,
  current,
  workspaceId,
  onNavigate,
}: {
  chat: RecentChat;
  current: boolean;
  workspaceId: string;
  onNavigate?: () => void;
}) {
  const router = useRouter();
  const pathname = usePathname();
  const [menu, setMenu] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [title, setTitle] = useState(chat.title ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ref = useRef<HTMLLIElement>(null);
  const state = chatState(chat);
  const base = `/api/workspaces/${workspaceId}/agent/conversations/${chat.id}`;

  useEffect(() => {
    if (!menu) return;
    const close = (e: MouseEvent | KeyboardEvent) => {
      if (
        e instanceof KeyboardEvent ? e.key === 'Escape' : !ref.current?.contains(e.target as Node)
      )
        setMenu(false);
    };
    document.addEventListener('mousedown', close);
    document.addEventListener('keydown', close);
    return () => {
      document.removeEventListener('mousedown', close);
      document.removeEventListener('keydown', close);
    };
  }, [menu]);

  const rename = async () => {
    const next = title.trim();
    if (!next || next === chat.title) {
      setRenaming(false);
      return;
    }
    setBusy(true);
    const res = await api(base, { method: 'PATCH', body: { title: next } });
    setBusy(false);
    if (!res.ok) {
      setError(res.error.message);
      return;
    }
    setRenaming(false);
    setError(null);
    announceChatsChanged();
  };

  const remove = async () => {
    setBusy(true);
    const res = await api(base, { method: 'DELETE' });
    setBusy(false);
    if (!res.ok) {
      setError(res.error.message);
      return;
    }
    setConfirmDelete(false);
    announceChatsChanged();
    if (pathname?.includes(chat.id)) router.push(NEW_CHAT_HREF);
  };

  if (renaming) {
    return (
      <li ref={ref} className="px-1 py-1">
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void rename();
          }}
          className="flex items-center gap-1"
        >
          <label className="sr-only" htmlFor={`rename-${chat.id}`}>
            Chat name
          </label>
          <input
            id={`rename-${chat.id}`}
            autoFocus
            value={title}
            maxLength={120}
            onChange={(e) => setTitle(e.target.value)}
            onKeyDown={(e) => e.key === 'Escape' && setRenaming(false)}
            className="min-w-0 flex-1 rounded-full border border-black/10 bg-white px-3 py-1.5 text-sm text-ink outline-none focus-visible:ring-2 focus-visible:ring-ink/30"
          />
          <button
            type="submit"
            disabled={busy}
            className="rounded-full bg-ink px-3 py-1.5 text-xs font-semibold text-white hover:bg-black"
          >
            Save
          </button>
        </form>
        {error ? <p className="px-2 pt-1 text-xs text-red-700">{error}</p> : null}
      </li>
    );
  }

  return (
    <li ref={ref} className="group relative">
      <Link
        href={`/app/agent/${chat.id}` as Route}
        onClick={onNavigate}
        aria-current={current ? 'page' : undefined}
        className={cx(
          'flex items-center gap-2 rounded-full py-2 pl-3.5 pr-9 text-sm outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ink/30',
          current
            ? 'bg-white/90 font-medium text-ink shadow-[0_1px_2px_rgb(15_23_42/0.06)]'
            : 'text-slate-700 hover:bg-white/60',
        )}
      >
        <span className="min-w-0 flex-1 truncate">{chat.title ?? 'New chat'}</span>
        {state ? (
          <span
            className={cx(
              'h-2 w-2 shrink-0 rounded-full',
              state === 'running' ? 'bg-emerald-500' : 'bg-slate-300',
            )}
            title={CHAT_STATE_COPY[state]}
            aria-label={CHAT_STATE_COPY[state].toLowerCase()}
          />
        ) : null}
      </Link>
      <button
        type="button"
        aria-label={`Chat options: ${chat.title ?? 'New chat'}`}
        aria-haspopup="menu"
        aria-expanded={menu}
        onClick={() => setMenu((m) => !m)}
        className={cx(
          'absolute right-1.5 top-1/2 -translate-y-1/2 rounded-full p-1 text-slate-500 outline-none hover:bg-white hover:text-ink focus-visible:ring-2 focus-visible:ring-ink/30',
          menu || current
            ? 'opacity-100'
            : 'opacity-100 lg:opacity-0 lg:group-hover:opacity-100 lg:focus-visible:opacity-100',
        )}
      >
        <Icon name="more" className="h-4 w-4" />
      </button>
      {menu ? (
        <div
          role="menu"
          className="glass-strong absolute right-1 top-full z-50 mt-1 w-40 rounded-2xl p-1"
        >
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              setMenu(false);
              setTitle(chat.title ?? '');
              setRenaming(true);
            }}
            className="flex w-full items-center gap-2 rounded-xl px-2.5 py-2 text-left text-sm text-ink hover:bg-white"
          >
            <Icon name="pencil" className="h-4 w-4" />
            Rename
          </button>
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              setMenu(false);
              setConfirmDelete(true);
            }}
            className="flex w-full items-center gap-2 rounded-xl px-2.5 py-2 text-left text-sm text-red-700 hover:bg-red-50"
          >
            <Icon name="trash" className="h-4 w-4" />
            Delete
          </button>
        </div>
      ) : null}
      {confirmDelete ? (
        <div className="mx-1 mb-1 mt-1 rounded-2xl bg-white/95 p-3 text-xs text-slate-700 shadow-card">
          <p>
            Delete this chat?
            {chat.campaign?.status === 'active' ? ' Its search is paused and kept.' : ''}
          </p>
          {error ? <p className="pt-1 text-red-700">{error}</p> : null}
          <div className="mt-2 flex gap-2">
            <button
              type="button"
              disabled={busy}
              onClick={() => void remove()}
              className="rounded-full bg-red-600 px-3 py-1 font-semibold text-white hover:bg-red-700"
            >
              Delete
            </button>
            <button
              type="button"
              onClick={() => setConfirmDelete(false)}
              className="rounded-full bg-white px-3 py-1 font-semibold text-ink ring-1 ring-black/10 hover:bg-slate-50"
            >
              Cancel
            </button>
          </div>
        </div>
      ) : null}
    </li>
  );
}

export function RecentChatList({
  chats,
  currentId,
  workspaceId,
  onNavigate,
}: {
  chats: RecentChat[] | null;
  currentId: string | null;
  workspaceId: string;
  onNavigate?: () => void;
}) {
  if (chats === null) {
    return <p className="px-3.5 py-2 text-xs text-muted">Loading chats…</p>;
  }
  if (chats.length === 0) {
    return <p className="px-3.5 py-2 text-xs text-muted">No chats yet.</p>;
  }
  return (
    <ul className="flex flex-col gap-0.5" aria-label="Recent chats">
      {chats.map((c) => (
        <ChatRow
          key={c.id}
          chat={c}
          current={c.id === currentId}
          workspaceId={workspaceId}
          onNavigate={onNavigate}
        />
      ))}
    </ul>
  );
}
