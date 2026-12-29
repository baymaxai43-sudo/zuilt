import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { AppError } from '@zuilt/errors';
import { uuidParam } from '@zuilt/workspaces/schemas';
import { AgentChat, AgentThreadLoader, type AgentDetail } from '@/components/agent';
import { backendData } from '@/lib/server/backend';
import { serverLogger } from '@/lib/server/runtime';
import { requireAppViewer } from '@/lib/server/viewer';

export const metadata: Metadata = { title: 'Chat' };
export const dynamic = 'force-dynamic';

type Props = { params: Promise<{ conversationId: string }> };

/** How long the server waits for the thread before letting the browser load it (ms). */
const THREAD_TIMEOUT_MS = 4_000;

/**
 * One chat. The thread is read on the server so it paints with the page; if that read is
 * slow or fails (anything but "not found"), the page still renders and the browser loads
 * the thread with a retry — a thread never ends on an error screen.
 */
export default async function ConversationPage({ params }: Props) {
  const { conversationId: raw } = await params;
  const parsed = uuidParam.safeParse(raw);
  if (!parsed.success) notFound();
  const { active } = await requireAppViewer(`/app/agent/${parsed.data}`);
  let initial: AgentDetail | null = null;
  try {
    initial = await backendData<AgentDetail>(
      `/api/workspaces/${active.workspaceId}/agent/conversations/${parsed.data}`,
      { timeoutMs: THREAD_TIMEOUT_MS },
    );
  } catch (error) {
    if (error instanceof AppError && error.code === 'NOT_FOUND') notFound();
    serverLogger().warn('thread not loaded on the server; the browser loads it', {
      conversationId: parsed.data,
      err: error,
    });
  }
  return initial ? (
    <AgentChat key={parsed.data} workspaceId={active.workspaceId} initial={initial} />
  ) : (
    <AgentThreadLoader workspaceId={active.workspaceId} conversationId={parsed.data} />
  );
}
