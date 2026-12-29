'use client';

import type { Route } from 'next';
import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';
import type { ConversationView } from '@zuilt/agent';
import { api } from '@/lib/client/api';
import { cx } from './ui';

/**
 * The member's recent chats (newest first), for the sidebar and the mobile menu. Each
 * row is one conversation; a dot marks a chat whose reply is being written right now.
 * Loaded in the browser after the page paints, so it never slows the first paint.
 */

export type RecentChat = Pick<ConversationView, 'id' | 'title' | 'messageCount'> & {
  running?: boolean;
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

export function RecentChatList({
  chats,
  currentId,
  onNavigate,
}: {
  chats: RecentChat[] | null;
  currentId: string | null;
  onNavigate?: () => void;
}) {
  if (chats === null) {
    return <p className="px-3 py-2 text-xs text-subtle">Loading chats…</p>;
  }
  if (chats.length === 0) {
    return <p className="px-3 py-2 text-xs text-subtle">No chats yet.</p>;
  }
  return (
    <ul className="flex flex-col gap-0.5" aria-label="Recent chats">
      {chats.map((c) => {
        const current = c.id === currentId;
        return (
          <li key={c.id}>
            <Link
              href={`/app/agent/${c.id}` as Route}
              onClick={onNavigate}
              aria-current={current ? 'page' : undefined}
              className={cx(
                'flex items-center gap-2 rounded-lg px-3 py-2 text-sm outline-none focus-visible:ring-2 focus-visible:ring-brand/40',
                current ? 'bg-slate-100 font-medium text-ink' : 'text-slate-600 hover:bg-slate-50',
              )}
            >
              <span className="min-w-0 flex-1 truncate">{c.title ?? 'New chat'}</span>
              {c.running ? (
                <span
                  className="h-2 w-2 shrink-0 rounded-full bg-emerald-500"
                  title="Working"
                  aria-label="working"
                />
              ) : null}
            </Link>
          </li>
        );
      })}
    </ul>
  );
}
