import type { Metadata, Route } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { assessConversation, getConversationDetail } from '@zuilt/agent';
import { AppError } from '@zuilt/errors';
import { uuidParam } from '@zuilt/workspaces';
import { AgentChat, type AgentDetail } from '@/components/agent';
import { defaultServices } from '@/lib/server/services';
import { toActor } from '@/lib/server/session';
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
  const sql = defaultServices.sql();
  const actor = toActor(viewer.user);
  let initial: AgentDetail;
  try {
    const detail = await getConversationDetail(sql, actor, active.workspaceId, parsed.data);
    const { assessment } = await assessConversation(sql, actor, detail.conversation);
    initial = {
      ...detail,
      assessment: { requirements: assessment.requirements, blocked: assessment.blocked },
      aiConfigured: defaultServices.identity().ai.isConfigured(),
    };
  } catch (error) {
    if (error instanceof AppError && error.code === 'NOT_FOUND') notFound();
    throw error;
  }
  const c = initial.conversation;

  return (
    <div className="flex flex-col gap-6">
      <div>
        <Link href={'/app/agent' as Route} className="text-sm font-semibold text-brand">
          ← Conversations
        </Link>
        <h1 className="mt-2 text-2xl font-bold tracking-tight sm:text-3xl">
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
