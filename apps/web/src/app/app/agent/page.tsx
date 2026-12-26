import type { Metadata, Route } from 'next';
import Link from 'next/link';
import { listConversations } from '@zuilt/agent';
import { AI_NOT_CONFIGURED_COPY } from '@zuilt/agent/model';
import { listCampaigns } from '@zuilt/campaigns';
import { NewConversationForm } from '@/components/agent';
import { Alert, Card } from '@/components/ui';
import { defaultServices } from '@/lib/server/services';
import { toActor } from '@/lib/server/session';
import { requireAppViewer } from '@/lib/server/viewer';

export const metadata: Metadata = { title: 'Agent' };
export const dynamic = 'force-dynamic';

type Props = { searchParams: Promise<{ campaign?: string }> };

/** The central ZUILT assistant (spec §4.4): your conversations, by scope. */
export default async function AgentPage({ searchParams }: Props) {
  const viewer = await requireAppViewer('/app/agent');
  const { active } = viewer;
  const { campaign } = await searchParams;
  const sql = defaultServices.sql();
  const actor = toActor(viewer.user);
  const [conversations, campaigns] = await Promise.all([
    listConversations(sql, actor, active.workspaceId),
    listCampaigns(sql, actor, active.workspaceId, 'current'),
  ]);
  const aiConfigured = defaultServices.identity().ai.isConfigured();

  return (
    <div className="flex flex-col gap-6">
      <div>
        <h1 className="text-2xl font-bold tracking-tight sm:text-3xl">Agent</h1>
        <p className="mt-1 text-sm text-muted">
          {active.name} · your conversations are visible only to you
        </p>
      </div>
      {!aiConfigured ? <Alert tone="info">{AI_NOT_CONFIGURED_COPY}</Alert> : null}
      <Card>
        <h2 className="text-lg font-semibold">New conversation</h2>
        <p className="mb-4 mt-1 text-sm text-muted">
          A campaign conversation only uses that campaign’s information, and answers you give are
          saved to that campaign. A profile conversation saves answers to your professional profile.
        </p>
        <NewConversationForm
          workspaceId={active.workspaceId}
          campaigns={campaigns.map((c) => ({ id: c.id, name: c.name }))}
          defaultCampaignId={campaigns.some((c) => c.id === campaign) ? campaign : null}
        />
      </Card>
      <Card>
        <h2 className="text-lg font-semibold">Your conversations</h2>
        {conversations.length === 0 ? (
          <p className="mt-2 text-sm text-muted">No conversations yet.</p>
        ) : (
          <ul className="mt-3 divide-y divide-slate-100">
            {conversations.map((c) => (
              <li key={c.id} className="py-3">
                <Link href={`/app/agent/${c.id}` as Route} className="font-semibold text-brand">
                  {c.title ?? 'New conversation'}
                </Link>
                <p className="text-xs text-muted">
                  {c.campaign ? `Campaign: ${c.campaign.name}` : 'Profile and workspace'} ·{' '}
                  {c.messageCount} message{c.messageCount === 1 ? '' : 's'}
                  {c.lastMessageAt ? ` · last ${c.lastMessageAt.slice(0, 10)}` : ''}
                </p>
              </li>
            ))}
          </ul>
        )}
      </Card>
    </div>
  );
}
