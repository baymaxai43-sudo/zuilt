import type { Metadata } from 'next';
import { AgentHome } from '@/components/agent';
import { requireAppViewer } from '@/lib/server/viewer';

export const metadata: Metadata = { title: 'New chat' };
export const dynamic = 'force-dynamic';

/**
 * A new chat. Nothing is read here beyond the signed-in viewer (shared with the layout),
 * so the page paints at once; the recent-chats list loads in the browser.
 */
export default async function AgentPage() {
  const { active } = await requireAppViewer('/app/agent');
  return <AgentHome workspaceId={active.workspaceId} />;
}
