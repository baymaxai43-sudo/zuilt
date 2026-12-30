import { z } from 'zod';
import { withUserContext, type Sql, type Tx, type UserActor } from '@zuilt/db';
import { campaignError } from '@zuilt/campaigns';
import type { EmploymentType, WorkArrangement } from '@zuilt/campaigns/model';
import { requireMembership } from '@zuilt/workspaces';
import { mapOpportunityDbErrors, opportunityError } from './errors';
import type { MatchExplanation } from './matching';
import { companyKey } from './normalize';
import type { ResearchNote } from './pipeline';

/**
 * Member-facing opportunity services (spec §8, §9): reads under RLS, writes through the
 * private.* functions inside withUserContext. Membership is checked first for clean
 * 404/403s; the database re-checks everything and audits writes.
 */

const iso = (v: Date | string | null | undefined): string | null =>
  v === null || v === undefined ? null : new Date(v).toISOString();
const isoDate = (v: Date | string | null): string | null => {
  if (v === null) return null;
  if (typeof v === 'string') return v.slice(0, 10);
  // postgres.js parses `date` columns as UTC midnight; keep the calendar day.
  return v.toISOString().slice(0, 10);
};

const call = <T>(sql: Sql, actor: UserActor, fn: (tx: Tx) => Promise<T>) =>
  mapOpportunityDbErrors(withUserContext(sql, actor, fn));

export const OPPORTUNITY_STATUSES = ['new', 'shortlisted', 'dismissed'] as const;
export type OpportunityStatus = (typeof OPPORTUNITY_STATUSES)[number];

export const setOpportunityStatusInput = z
  .object({ status: z.enum(OPPORTUNITY_STATUSES) })
  .strict();

export const OPPORTUNITY_FILTERS = ['active', 'dismissed', 'all'] as const;
export type OpportunityFilter = (typeof OPPORTUNITY_FILTERS)[number];

export interface OpportunitySourceView {
  url: string;
  provider: string;
  fetchedAt: string;
}

export interface OpportunityView {
  id: string;
  campaignId: string;
  title: string;
  company: string | null;
  /** Key of the company's research notes (CompanyResearchView.companyKey). */
  companyKey: string | null;
  description: string | null;
  location: string | null;
  workArrangement: WorkArrangement | null;
  employmentType: EmploymentType | null;
  salaryText: string | null;
  requiredSkills: string[];
  deadline: string | null;
  applicationUrl: string;
  sourceUrl: string;
  sourceHost: string;
  sourceProvider: string;
  retrievedVia: 'search_result' | 'listing_page';
  verification: 'verified' | 'unverified';
  verificationNote: string | null;
  fetchedAt: string;
  discoveredAt: string;
  lastSeenAt: string;
  /** How many times discovery found it (duplicates included). */
  seenCount: number;
  sources: OpportunitySourceView[];
  status: OpportunityStatus;
  /** Phase 4: job, gig or local business; the public contact email seen on its pages. */
  targetKind: 'job' | 'gig' | 'business';
  contactEmail: string | null;
  match: {
    score: number;
    method: 'rules';
    explanation: MatchExplanation;
    matchedAt: string;
  } | null;
}

export type DiscoveryRunStatusView =
  'queued' | 'running' | 'completed' | 'failed' | 'not_configured' | 'cancelled';

export interface DiscoveryRunView {
  id: string;
  campaignId: string;
  trigger: 'manual' | 'agent';
  status: DiscoveryRunStatusView;
  searchProvider: string | null;
  queries: string[];
  counts: {
    resultsFound: number;
    new: number;
    duplicates: number;
    invalid: number;
    excluded: number;
  };
  invalidReasons: Record<string, number>;
  errorReason: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

export interface CompanyResearchView {
  companyKey: string;
  companyName: string;
  notes: ResearchNote[];
  provider: string;
  researchedAt: string;
}

interface OpportunityRow {
  id: string;
  campaign_id: string;
  title: string;
  company: string | null;
  description: string | null;
  location: string | null;
  work_arrangement: WorkArrangement | null;
  employment_type: EmploymentType | null;
  salary_text: string | null;
  required_skills: string[];
  deadline: Date | string | null;
  application_url: string;
  source_url: string;
  source_host: string;
  source_provider: string;
  retrieved_via: 'search_result' | 'listing_page';
  verification: 'verified' | 'unverified';
  verification_note: string | null;
  fetched_at: Date;
  discovered_at: Date;
  last_seen_at: Date;
  seen_count: number;
  status: OpportunityStatus;
  match_score: number | null;
  match_method: 'rules' | null;
  match_explanation: MatchExplanation | null;
  matched_at: Date | null;
  target_kind?: 'job' | 'gig' | 'business';
  contact_email?: string | null;
}

interface SourceRow {
  opportunity_id: string;
  url: string;
  provider: string;
  fetched_at: Date;
}

interface RunRow {
  id: string;
  campaign_id: string;
  trigger: 'manual' | 'agent';
  status: DiscoveryRunStatusView;
  search_provider: string | null;
  queries: string[];
  results_found: number;
  new_count: number;
  duplicate_count: number;
  invalid_count: number;
  excluded_count: number;
  invalid_reasons: Record<string, number>;
  error_reason: string | null;
  created_at: Date;
  started_at: Date | null;
  finished_at: Date | null;
}

interface ResearchRow {
  company_key: string;
  company_name: string;
  notes: ResearchNote[];
  provider: string;
  researched_at: Date;
}

export function toOpportunity(r: OpportunityRow, sources: SourceRow[]): OpportunityView {
  return {
    id: r.id,
    campaignId: r.campaign_id,
    title: r.title,
    company: r.company,
    companyKey: r.company ? companyKey(r.company) : null,
    description: r.description,
    location: r.location,
    workArrangement: r.work_arrangement,
    employmentType: r.employment_type,
    salaryText: r.salary_text,
    requiredSkills: r.required_skills,
    deadline: isoDate(r.deadline),
    applicationUrl: r.application_url,
    sourceUrl: r.source_url,
    sourceHost: r.source_host,
    sourceProvider: r.source_provider,
    retrievedVia: r.retrieved_via,
    verification: r.verification,
    verificationNote: r.verification_note,
    fetchedAt: iso(r.fetched_at)!,
    discoveredAt: iso(r.discovered_at)!,
    lastSeenAt: iso(r.last_seen_at)!,
    seenCount: r.seen_count,
    sources: sources
      .filter((s) => s.opportunity_id === r.id)
      .map((s) => ({ url: s.url, provider: s.provider, fetchedAt: iso(s.fetched_at)! })),
    status: r.status,
    targetKind: r.target_kind ?? 'job',
    contactEmail: r.contact_email ?? null,
    match:
      r.match_score === null || r.match_explanation === null
        ? null
        : {
            score: r.match_score,
            method: 'rules',
            explanation: r.match_explanation,
            matchedAt: iso(r.matched_at)!,
          },
  };
}

export function toRun(r: RunRow): DiscoveryRunView {
  return {
    id: r.id,
    campaignId: r.campaign_id,
    trigger: r.trigger,
    status: r.status,
    searchProvider: r.search_provider,
    queries: r.queries,
    counts: {
      resultsFound: r.results_found,
      new: r.new_count,
      duplicates: r.duplicate_count,
      invalid: r.invalid_count,
      excluded: r.excluded_count,
    },
    invalidReasons: r.invalid_reasons,
    errorReason: r.error_reason,
    createdAt: iso(r.created_at)!,
    startedAt: iso(r.started_at),
    finishedAt: iso(r.finished_at),
  };
}

async function requireCampaign(tx: Tx, workspaceId: string, campaignId: string) {
  const [row] = await tx<{ id: string }[]>`
    select id from public.campaigns where id = ${campaignId} and workspace_id = ${workspaceId}`;
  if (!row) throw campaignError('campaign_not_found');
}

export interface CampaignOpportunities {
  opportunities: OpportunityView[];
  latestRun: DiscoveryRunView | null;
  research: CompanyResearchView[];
}

export async function listCampaignOpportunities(
  sql: Sql,
  actor: UserActor,
  workspaceId: string,
  campaignId: string,
  opts: { filter?: OpportunityFilter; limit?: number } = {},
): Promise<CampaignOpportunities> {
  await requireMembership(sql, actor, workspaceId);
  const filter = opts.filter ?? 'active';
  const limit = Math.min(Math.max(opts.limit ?? 100, 1), 200);
  return call(sql, actor, async (tx) => {
    await requireCampaign(tx, workspaceId, campaignId);
    const rows = await tx<OpportunityRow[]>`
      select * from public.opportunities
      where campaign_id = ${campaignId}
        ${filter === 'active' ? tx`and status <> 'dismissed'` : tx``}
        ${filter === 'dismissed' ? tx`and status = 'dismissed'` : tx``}
      order by (status = 'shortlisted') desc, match_score desc nulls last, discovered_at desc
      limit ${limit}`;
    const sources = rows.length
      ? await tx<SourceRow[]>`
          select opportunity_id, url, provider, fetched_at from public.opportunity_sources
          where opportunity_id in ${tx(rows.map((r) => r.id))} order by created_at`
      : [];
    const [run] = await tx<RunRow[]>`
      select * from public.opportunity_discovery_runs where campaign_id = ${campaignId}
      order by created_at desc limit 1`;
    const keys = [
      ...new Set(rows.flatMap((r) => (r.company ? [companyKey(r.company)] : [])).filter(Boolean)),
    ] as string[];
    const research = keys.length
      ? await tx<ResearchRow[]>`
          select company_key, company_name, notes, provider, researched_at
          from public.company_research
          where workspace_id = ${workspaceId} and company_key in ${tx(keys)}
          order by company_name`
      : [];
    return {
      opportunities: rows.map((r) => toOpportunity(r, sources)),
      latestRun: run ? toRun(run) : null,
      research: research.map((r) => ({
        companyKey: r.company_key,
        companyName: r.company_name,
        notes: r.notes,
        provider: r.provider,
        researchedAt: iso(r.researched_at)!,
      })),
    };
  });
}

export async function requestOpportunityDiscovery(
  sql: Sql,
  actor: UserActor,
  workspaceId: string,
  campaignId: string,
): Promise<DiscoveryRunView> {
  await requireMembership(sql, actor, workspaceId);
  return call(sql, actor, async (tx) => {
    await requireCampaign(tx, workspaceId, campaignId);
    const [created] = await tx<{ id: string }[]>`
      select private.request_opportunity_discovery(${campaignId}) as id`;
    const [run] = await tx<RunRow[]>`
      select * from public.opportunity_discovery_runs where id = ${created!.id}`;
    return toRun(run!);
  });
}

export async function setOpportunityStatus(
  sql: Sql,
  actor: UserActor,
  workspaceId: string,
  opportunityId: string,
  status: OpportunityStatus,
): Promise<OpportunityView> {
  await requireMembership(sql, actor, workspaceId);
  return call(sql, actor, async (tx) => {
    const [own] = await tx<{ id: string }[]>`
      select id from public.opportunities where id = ${opportunityId} and workspace_id = ${workspaceId}`;
    if (!own) throw opportunityError('opportunity_not_found');
    await tx`select private.set_opportunity_status(${opportunityId}, ${status})`;
    const [row] = await tx<OpportunityRow[]>`
      select * from public.opportunities where id = ${opportunityId}`;
    const sources = await tx<SourceRow[]>`
      select opportunity_id, url, provider, fetched_at from public.opportunity_sources
      where opportunity_id = ${opportunityId} order by created_at`;
    return toOpportunity(row!, sources);
  });
}
