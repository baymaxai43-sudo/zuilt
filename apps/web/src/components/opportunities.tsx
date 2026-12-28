'use client';

import { useCallback, useEffect, useState } from 'react';
import type {
  CampaignOpportunities,
  CompanyResearchView,
  DiscoveryRunView,
  OpportunityStatus,
  OpportunityView,
} from '@zuilt/opportunities';
import type { ApplicationStage } from '@zuilt/applications/model';
import { api } from '@/lib/client/api';
import { PrepareApplicationButton } from './applications';
import { Alert, Button, EmptyState } from './ui';

/**
 * Campaign opportunities (spec §8, §9, M8): real listings with their source and
 * retrieval time, duplicate counts, the rule-based match explanation, company research
 * notes with their links, and the latest discovery run. Nothing here is generated: an
 * empty list stays empty, and an unconfigured search provider is said plainly.
 */

const RUN_COPY: Record<DiscoveryRunView['status'], string> = {
  queued: 'Waiting for the background worker…',
  running: 'Searching…',
  completed: 'Finished',
  failed: 'Could not finish',
  not_configured: 'Search is not configured on this deployment yet, so nothing was searched.',
  cancelled: 'Cancelled',
};

const REASON_COPY: Record<string, string> = {
  not_a_listing: 'not a single listing',
  url_not_allowed: 'unsafe or invalid link',
  page_not_found: 'listing page gone',
  page_empty: 'empty page',
  redirect_not_allowed: 'unsafe redirect',
  missing_title: 'no title',
  search_rate_limited: 'the search provider is rate limiting requests',
  search_timeout: 'the search provider did not answer in time',
  search_failed: 'the search provider returned an error',
  access_revoked: 'the member who asked no longer has access',
  lease_expired: 'the worker stopped before finishing',
  timeout: 'it took too long',
};

const VERIFY_NOTE: Record<string, string> = {
  page_fetch_not_configured: 'listing pages are not opened on this deployment',
  blocked_by_robots: 'the site does not allow automated reading',
  robots_unavailable: 'the site’s robots rules could not be read',
  page_fetch_limit: 'page limit for this run reached',
  fetch_failed: 'the page could not be opened',
  fetch_timeout: 'the page took too long',
  fetch_rate_limited: 'the page fetcher was rate limited',
};

const label = (v: string) => v.replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase());
const when = (iso: string) =>
  new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });

function RunLine({ run }: { run: DiscoveryRunView | null }) {
  if (!run) return <p className="text-sm text-muted">No search has run for this campaign yet.</p>;
  const c = run.counts;
  const reasons = Object.entries(run.invalidReasons)
    .map(([k, n]) => `${n} ${REASON_COPY[k] ?? label(k).toLowerCase()}`)
    .join(', ');
  return (
    <div className="text-sm">
      <p>
        <span className="font-medium">Last search:</span> {RUN_COPY[run.status]}
        {run.status === 'failed' && run.errorReason
          ? ` (${REASON_COPY[run.errorReason] ?? label(run.errorReason).toLowerCase()})`
          : ''}{' '}
        <span className="text-muted">· {when(run.finishedAt ?? run.createdAt)}</span>
      </p>
      {run.status === 'completed' ? (
        <p className="text-muted">
          {c.resultsFound} results · {c.new} new · {c.duplicates} duplicates · {c.invalid} set aside
          {reasons ? ` (${reasons})` : ''} · {c.excluded} excluded companies
        </p>
      ) : null}
    </div>
  );
}

function Research({ research }: { research: CompanyResearchView | undefined }) {
  if (!research) return null;
  return (
    <details className="mt-2 text-sm">
      <summary className="cursor-pointer font-medium">
        About {research.companyName} ({research.notes.length} sources, unverified)
      </summary>
      <ul className="mt-2 flex flex-col gap-2">
        {research.notes.map((n) => (
          <li key={n.url}>
            <a
              href={n.url}
              target="_blank"
              rel="noopener noreferrer nofollow"
              className="text-brand"
            >
              {n.title}
            </a>
            {n.snippet ? <p className="text-muted">{n.snippet}</p> : null}
          </li>
        ))}
      </ul>
      <p className="mt-1 text-xs text-muted">Researched {when(research.researchedAt)}.</p>
    </details>
  );
}

function List({ title, items }: { title: string; items: string[] }) {
  if (items.length === 0) return null;
  return (
    <div>
      <p className="font-medium">{title}</p>
      <ul className="ml-4 list-disc text-muted">
        {items.map((i) => (
          <li key={i}>{i}</li>
        ))}
      </ul>
    </div>
  );
}

export type ApplicationsByOpportunity = Record<string, { id: string; stage: ApplicationStage }>;

function OpportunityCard({
  o,
  research,
  canEdit,
  onStatus,
  workspaceId,
  application,
}: {
  o: OpportunityView;
  research: CompanyResearchView | undefined;
  canEdit: boolean;
  onStatus: (id: string, status: OpportunityStatus) => void;
  workspaceId: string;
  application: ApplicationsByOpportunity[string] | undefined;
}) {
  const m = o.match?.explanation;
  return (
    <li className="rounded-xl border border-line p-4">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <a
            href={o.applicationUrl}
            target="_blank"
            rel="noopener noreferrer nofollow"
            className="font-semibold hover:text-brand"
          >
            {o.title}
          </a>
          <p className="text-sm">
            {o.company ?? 'Company not stated'}
            {o.location ? ` · ${o.location}` : ''}
            {o.workArrangement ? ` · ${label(o.workArrangement)}` : ''}
            {o.employmentType ? ` · ${label(o.employmentType)}` : ''}
          </p>
          {o.salaryText || o.deadline ? (
            <p className="text-xs text-muted">
              {o.salaryText ? `Pay: ${o.salaryText}` : ''}
              {o.salaryText && o.deadline ? ' · ' : ''}
              {o.deadline ? `Deadline: ${o.deadline}` : ''}
            </p>
          ) : null}
        </div>
        {m ? (
          <div className="text-right">
            <p className="text-lg font-bold">{m.score}/100</p>
            <p className="text-xs text-muted">{m.label}</p>
          </div>
        ) : null}
      </div>
      <p className="mt-2 text-xs text-muted">
        Source:{' '}
        <a
          href={o.sourceUrl}
          target="_blank"
          rel="noopener noreferrer nofollow"
          className="underline"
        >
          {o.sourceHost}
        </a>{' '}
        via {o.sourceProvider} · retrieved {when(o.fetchedAt)} ·{' '}
        {o.verification === 'verified'
          ? 'listing page read'
          : `search result only${o.verificationNote ? ` (${VERIFY_NOTE[o.verificationNote] ?? label(o.verificationNote).toLowerCase()})` : ''}`}
        {o.seenCount > 1 ? ` · found ${o.seenCount} times (${o.sources.length} links)` : ''}
        {o.status !== 'new' ? ` · ${label(o.status)}` : ''}
      </p>
      {m ? (
        <details className="mt-2 text-sm">
          <summary className="cursor-pointer font-medium">{m.summary} Why?</summary>
          <div className="mt-2 flex flex-col gap-2">
            <List title="Why it matches" items={m.matches} />
            <List title="Requirements you meet" items={m.satisfied} />
            <List title="Requirements not in your confirmed information" items={m.missing} />
            <List title="Weaknesses" items={m.weaknesses} />
            <List title="Not stated in the listing" items={m.unknown} />
            <p className="text-xs text-muted">
              Based on {m.basis.primaryCv ? `your primary CV “${m.basis.primaryCv}” and ` : ''}
              {m.basis.verifiedFacts} confirmed facts. {m.disclaimer}
            </p>
          </div>
        </details>
      ) : null}
      <Research research={research} />
      {canEdit || application ? (
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <PrepareApplicationButton
            workspaceId={workspaceId}
            campaignId={o.campaignId}
            opportunityId={o.id}
            application={application}
            canPrepare={canEdit && o.status !== 'dismissed'}
          />
          {!canEdit ? null : o.status !== 'shortlisted' ? (
            <Button variant="secondary" onClick={() => onStatus(o.id, 'shortlisted')}>
              Shortlist
            </Button>
          ) : null}
          {!canEdit ? null : o.status !== 'dismissed' ? (
            <Button variant="ghost" onClick={() => onStatus(o.id, 'dismissed')}>
              Dismiss
            </Button>
          ) : (
            <Button variant="ghost" onClick={() => onStatus(o.id, 'new')}>
              Restore
            </Button>
          )}
        </div>
      ) : null}
    </li>
  );
}

export function CampaignOpportunitiesPanel({
  workspaceId,
  campaignId,
  initial,
  canSearch,
  canEdit,
  applications = {},
}: {
  workspaceId: string;
  campaignId: string;
  initial: CampaignOpportunities;
  /** Applications already prepared, by opportunity id (M9). */
  applications?: ApplicationsByOpportunity;
  /** Active campaigns only. */
  canSearch: boolean;
  canEdit: boolean;
}) {
  const [data, setData] = useState(initial);
  const [filter, setFilter] = useState<'active' | 'dismissed'>('active');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const base = `/api/workspaces/${workspaceId}/campaigns/${campaignId}/opportunities`;
  const open = data.latestRun?.status === 'queued' || data.latestRun?.status === 'running';

  const reload = useCallback(
    async (f = filter) => {
      const res = await api<CampaignOpportunities>(`${base}?filter=${f}`);
      if (res.ok) setData(res.data);
      else setError(res.error.message);
    },
    [base, filter],
  );

  useEffect(() => {
    if (!open) return;
    const timer = setInterval(() => void reload(), 4_000);
    return () => clearInterval(timer);
  }, [open, reload]);

  async function discover() {
    setBusy(true);
    setError(null);
    const res = await api(`${base}/discover`, { body: {} });
    setBusy(false);
    if (!res.ok) setError(res.error.message);
    await reload();
  }

  async function setStatus(id: string, status: OpportunityStatus) {
    setError(null);
    const res = await api(`/api/workspaces/${workspaceId}/opportunities/${id}/status`, {
      body: { status },
    });
    if (!res.ok) setError(res.error.message);
    await reload();
  }

  async function switchFilter(f: 'active' | 'dismissed') {
    setFilter(f);
    await reload(f);
  }

  const research = new Map(data.research.map((r) => [r.companyKey, r]));
  return (
    <div className="flex flex-col gap-4">
      {error ? <Alert>{error}</Alert> : null}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <RunLine run={data.latestRun} />
        {canSearch ? (
          <Button disabled={busy || open} onClick={() => void discover()}>
            {open ? 'Searching…' : 'Find opportunities'}
          </Button>
        ) : (
          <p className="text-sm text-muted">Resume the campaign to search for opportunities.</p>
        )}
      </div>
      <div className="inline-flex gap-1 self-start rounded-control border border-line bg-white p-1 text-sm shadow-card">
        {(['active', 'dismissed'] as const).map((f) => (
          <button
            key={f}
            type="button"
            onClick={() => void switchFilter(f)}
            className={`rounded-lg px-3 py-1.5 font-medium transition-colors ${filter === f ? 'bg-ink text-white shadow-sm' : 'text-muted hover:bg-slate-100 hover:text-ink'}`}
          >
            {f === 'active' ? 'Current' : 'Dismissed'}
          </button>
        ))}
      </div>
      {data.opportunities.length === 0 ? (
        <EmptyState
          compact
          icon={filter === 'active' ? 'search' : 'check'}
          title={filter === 'active' ? 'No opportunities yet' : 'Nothing dismissed'}
          description={
            filter === 'active'
              ? 'ZUILT only lists real openings it found, with their source.'
              : 'Opportunities you dismiss appear here.'
          }
        />
      ) : (
        <ul className="flex flex-col gap-3">
          {data.opportunities.map((o) => (
            <OpportunityCard
              key={o.id}
              o={o}
              research={o.companyKey ? research.get(o.companyKey) : undefined}
              canEdit={canEdit}
              onStatus={(id, s) => void setStatus(id, s)}
              workspaceId={workspaceId}
              application={applications[o.id]}
            />
          ))}
        </ul>
      )}
    </div>
  );
}
