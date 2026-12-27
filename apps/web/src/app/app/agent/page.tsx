import type { Metadata, Route } from 'next';
import Link from 'next/link';
import type { ConversationView } from '@zuilt/agent';
import { AI_NOT_CONFIGURED_COPY } from '@zuilt/agent/model';
import type { CampaignView } from '@zuilt/campaigns';
import { NewConversationForm } from '@/components/agent';
import { Alert, Card, CardHeader, EmptyState, Icon, PageHeader } from '@/components/ui';
import { backendData } from '@/lib/server/backend';
import { requireAppViewer } from '@/lib/server/viewer';

export const metadata: Metadata = { title: 'Agent' };
export const dynamic = 'force-dynamic';

type Props = { searchParams: Promise<{ campaign?: string }> };

/** The central ZUILT assistant (spec §4.4): your conversations, by scope. */
export default async function AgentPage({ searchParams }: Props) {
  const viewer = await requireAppViewer('/app/agent');
  const { active } = viewer;
  const { campaign } = await searchParams;
  const ws = `/api/workspaces/${active.workspaceId}`;
  const [{ conversations, aiConfigured }, { campaigns }] = await Promise.all([
    backendData<{ conversations: ConversationView[]; aiConfigured: boolean }>(
      `${ws}/agent/conversations`,
    ),
    backendData<{ campaigns: CampaignView[] }>(`${ws}/campaigns?filter=current`),
  ]);

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        eyebrow={active.name}
        title="Agent"
        description="Your central career agent. Conversations are visible only to you."
      />
      {!aiConfigured ? <Alert tone="info">{AI_NOT_CONFIGURED_COPY}</Alert> : null}
      <Card>
        <CardHeader
          title="New conversation"
          description="A campaign conversation only uses that campaign’s information, and answers you give are saved to that campaign. A profile conversation saves answers to your professional profile."
        />
        <NewConversationForm
          workspaceId={active.workspaceId}
          campaigns={campaigns.map((c) => ({ id: c.id, name: c.name }))}
          defaultCampaignId={campaigns.some((c) => c.id === campaign) ? campaign : null}
        />
      </Card>
      <Card>
        <CardHeader title="Your conversations" />
        {conversations.length === 0 ? (
          <EmptyState
            compact
            icon="agent"
            title="No conversations yet"
            description="Start one above. Your agent will ask what it needs to know."
          />
        ) : (
          <ul className="-mx-2 flex flex-col">
            {conversations.map((c) => (
              <li key={c.id}>
                <Link
                  href={`/app/agent/${c.id}` as Route}
                  className="group flex items-center gap-3 rounded-xl px-2 py-3 transition-colors hover:bg-surface"
                >
                  <span className="grid h-9 w-9 shrink-0 place-items-center rounded-xl bg-brand-50 text-brand ring-1 ring-brand-100">
                    <Icon name={c.campaign ? 'campaign' : 'user'} className="h-4 w-4" />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-semibold text-ink group-hover:text-brand">
                      {c.title ?? 'New conversation'}
                    </span>
                    <span className="block truncate text-xs text-muted">
                      {c.campaign ? `Campaign: ${c.campaign.name}` : 'Profile and workspace'} ·{' '}
                      {c.messageCount} message{c.messageCount === 1 ? '' : 's'}
                      {c.lastMessageAt ? ` · last ${c.lastMessageAt.slice(0, 10)}` : ''}
                    </span>
                  </span>
                  <Icon
                    name="arrow-right"
                    className="h-4 w-4 shrink-0 text-subtle transition-transform group-hover:translate-x-0.5"
                  />
                </Link>
              </li>
            ))}
          </ul>
        )}
      </Card>
    </div>
  );
}
