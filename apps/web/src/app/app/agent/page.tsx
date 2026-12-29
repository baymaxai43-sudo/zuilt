import type { Metadata } from 'next';
import type { Briefing, ConversationView } from '@zuilt/agent';
import type { CampaignView } from '@zuilt/campaigns';
import { AgentHome } from '@/components/agent';
import { backendData } from '@/lib/server/backend';
import { requireAppViewer } from '@/lib/server/viewer';

export const metadata: Metadata = { title: 'Agent' };
export const dynamic = 'force-dynamic';

type Props = { searchParams: Promise<{ campaign?: string }> };

/**
 * The central ZUILT assistant (spec §4.4): just the chat, opening with a briefing of what
 * needs the member. No conversation list is shown; the first message starts a
 * conversation at the chosen scope and opens its thread, where the reply streams.
 */
export default async function AgentPage({ searchParams }: Props) {
  const viewer = await requireAppViewer('/app/agent');
  const { active } = viewer;
  const { campaign } = await searchParams;
  const ws = `/api/workspaces/${active.workspaceId}`;
  // The conversations route also reports whether the assistant's AI is configured; only
  // that flag is used here.
  const [{ aiConfigured }, { campaigns }, briefing] = await Promise.all([
    backendData<{ conversations: ConversationView[]; aiConfigured: boolean }>(
      `${ws}/agent/conversations`,
    ),
    backendData<{ campaigns: CampaignView[] }>(`${ws}/campaigns?filter=current`),
    // The opening briefing is a nicety: the chat still works if it cannot be loaded.
    backendData<{ briefing: Briefing }>(`${ws}/agent/briefing`)
      .then((r) => r.briefing)
      .catch(() => null),
  ]);

  return (
    <AgentHome
      workspaceId={active.workspaceId}
      campaigns={campaigns.map((c) => ({ id: c.id, name: c.name }))}
      defaultCampaignId={campaigns.some((c) => c.id === campaign) ? campaign : null}
      aiConfigured={aiConfigured}
      briefing={briefing}
    />
  );
}
