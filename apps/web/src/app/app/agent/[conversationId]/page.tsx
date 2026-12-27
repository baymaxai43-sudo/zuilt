import type { Metadata } from 'next';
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
  return <AgentChat workspaceId={active.workspaceId} initial={initial} />;
}
