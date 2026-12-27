import type { Metadata, Route } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { AppError } from '@zuilt/errors';
import { uuidParam } from '@zuilt/workspaces/schemas';
import { AgentChat, type AgentDetail } from '@/components/agent';
import { backendData } from '@/lib/server/backend';
import { requireAppViewer } from '@/lib/server/viewer';

export const metadata: Metadata = { title: 'Conversation' };
export const dynamic = 'force-dynamic';

type Props = { params: Promise<{ conversationId: string }> };

export default async function ConversationPage({ params }: Props) {
  const { conversationId: raw } = await params;
  const parsed = uuidParam.safeParse(raw);
  if (!parsed.success) notFound();
  const viewer = await requireAppViewer(`/app/agent/${parsed.data}`);
  const { active } = viewer;
  let initial: AgentDetail;
  try {
    const detail = await backendData<AgentDetail>(
      `/api/workspaces/${active.workspaceId}/agent/conversations/${parsed.data}`,
    );
    initial = {
      ...detail,
      assessment: {
        requirements: detail.assessment.requirements,
        blocked: detail.assessment.blocked,
      },
    };
  } catch (error) {
    if (error instanceof AppError && error.code === 'NOT_FOUND') notFound();
    throw error;
  }
  const c = initial.conversation;

  return (
    <div className="flex flex-col gap-6">
      <div>
        <Link
          href={'/app/agent' as Route}
          className="inline-flex items-center gap-1 text-sm font-medium text-muted transition-colors hover:text-ink"
        >
          ← Conversations
        </Link>
        <h1 className="mt-2 text-2xl font-bold tracking-tight text-ink sm:text-[1.75rem]">
          {c.title ?? 'New conversation'}
        </h1>
        <p className="mt-1 text-sm text-muted">
          {c.campaign ? `Campaign: ${c.campaign.name}` : 'Profile and workspace'} · visible only to
          you
        </p>
      </div>
      <AgentChat workspaceId={active.workspaceId} initial={initial} />
    </div>
  );
}
