import type { Metadata, Route } from 'next';
import Link from 'next/link';
import type { ApprovalView } from '@zuilt/applications';
import { Alert, ButtonLink, Card, Icon, PageHeader, type IconName } from '@/components/ui';
import { backendCall } from '@/lib/server/backend';
import { requireAppViewer } from '@/lib/server/viewer';

export const metadata: Metadata = { title: 'Overview' };
export const dynamic = 'force-dynamic';

const QUICK_LINKS: { href: Route; title: string; body: string; icon: IconName }[] = [
  {
    href: '/app/agent' as Route,
    title: 'Talk to your agent',
    body: 'Ask questions, plan a search, or answer what it needs to know.',
    icon: 'agent',
  },
  {
    href: '/app/campaigns' as Route,
    title: 'Run a campaign',
    body: 'One campaign per goal, each with its own CVs, context and automation mode.',
    icon: 'campaign',
  },
  {
    href: '/app/cv-library' as Route,
    title: 'Build your CV library',
    body: 'Upload CVs and review the facts extracted into your professional profile.',
    icon: 'cv',
  },
  {
    href: '/app/activity' as Route,
    title: 'Follow the activity',
    body: 'See what your agent is working on and what it has done.',
    icon: 'activity',
  },
];

export default async function AppHome() {
  const viewer = await requireAppViewer('/app');
  const { active, account } = viewer;
  const canInvite = active.role === 'owner' || active.role === 'admin';
  const name = account.user.displayName;
  // Pending approvals (spec §4.3). A failed read hides the notice instead of breaking Overview.
  const pending = await backendCall<{ approvals: ApprovalView[] }>(
    `/api/workspaces/${active.workspaceId}/approvals?filter=pending`,
  );
  const pendingCount = pending.ok ? pending.data.approvals.length : 0;

  return (
    <div className="flex flex-col gap-8">
      <PageHeader
        eyebrow="Overview"
        title={name ? `Welcome, ${name}` : 'Welcome to ZUILT'}
        description={
          <>
            You are in <strong className="font-semibold text-ink">{active.name}</strong> as{' '}
            {active.role}.
          </>
        }
      />

      {pendingCount > 0 ? (
        <Alert
          tone="warning"
          title={`${pendingCount} approval${pendingCount === 1 ? '' : 's'} waiting for you`}
        >
          <Link href={'/app/applications' as Route} className="font-semibold underline">
            Review them in Applications
          </Link>
          . Nothing is sent without your approval unless a campaign has Autopilot on.
        </Alert>
      ) : null}

      <section
        aria-labelledby="start-title"
        className="relative overflow-hidden rounded-card bg-ink p-6 text-white shadow-raised sm:p-8"
      >
        <div
          aria-hidden
          className="absolute inset-0 bg-[radial-gradient(60%_80%_at_100%_0%,rgb(98_98_241/0.55),transparent),radial-gradient(40%_60%_at_0%_100%,rgb(14_165_164/0.3),transparent)]"
        />
        <div className="relative flex flex-col gap-6 md:flex-row md:items-center md:justify-between">
          <div className="max-w-xl">
            <p className="text-xs font-semibold uppercase tracking-[0.14em] text-brand-200">
              Early access
            </p>
            <h2 id="start-title" className="mt-2 text-xl font-semibold tracking-tight sm:text-2xl">
              Let your agent start working for you
            </h2>
            <p className="mt-2 text-sm leading-relaxed text-slate-300">
              Add a CV, create a campaign for your goal, and your agent will discover opportunities
              that fit. New capabilities arrive here as they launch.
            </p>
          </div>
          <div className="flex flex-col gap-2 sm:flex-row">
            <ButtonLink
              href={'/app/campaigns/new' as Route}
              variant="secondary"
              className="border-transparent"
            >
              <Icon name="plus" className="h-4 w-4" />
              New campaign
            </ButtonLink>
            <ButtonLink
              href={'/app/agent' as Route}
              variant="ghost"
              className="text-white ring-1 ring-white/25 hover:bg-white/10 hover:text-white"
            >
              Open agent
            </ButtonLink>
          </div>
        </div>
      </section>

      <section aria-labelledby="quick-title">
        <h2 id="quick-title" className="sr-only">
          Shortcuts
        </h2>
        <ul className="grid gap-4 sm:grid-cols-2">
          {QUICK_LINKS.map((q) => (
            <li key={q.href}>
              <Link
                href={q.href}
                className="group flex h-full items-start gap-4 rounded-card border border-line bg-white p-5 shadow-card transition hover:-translate-y-0.5 hover:border-brand-200 hover:shadow-raised"
              >
                <span className="grid h-11 w-11 shrink-0 place-items-center rounded-xl bg-brand-50 text-brand ring-1 ring-brand-100">
                  <Icon name={q.icon} className="h-5 w-5" />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="flex items-center gap-1.5 text-[15px] font-semibold text-ink">
                    {q.title}
                    <Icon
                      name="arrow-right"
                      className="h-4 w-4 text-subtle transition-transform group-hover:translate-x-0.5 group-hover:text-brand"
                    />
                  </span>
                  <span className="mt-1 block text-sm leading-relaxed text-muted">{q.body}</span>
                </span>
              </Link>
            </li>
          ))}
        </ul>
      </section>

      <Card>
        <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex items-start gap-4">
            <span className="grid h-11 w-11 shrink-0 place-items-center rounded-xl bg-slate-100 text-slate-600">
              <Icon name="users" className="h-5 w-5" />
            </span>
            <div>
              <h2 className="text-base font-semibold tracking-tight text-ink">People</h2>
              <p className="mt-1 text-sm text-muted">
                {canInvite
                  ? 'Invite someone to work in this workspace.'
                  : 'Only owners and admins can invite people to this workspace.'}
              </p>
            </div>
          </div>
          {canInvite ? (
            <ButtonLink href="/app/invite" variant="secondary">
              Invite people
            </ButtonLink>
          ) : null}
        </div>
      </Card>
    </div>
  );
}
