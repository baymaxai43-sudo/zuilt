import { z } from 'zod';
import { AppError } from '@zuilt/errors';
import { withUserContext, type Sql, type UserActor } from '@zuilt/db';
import { getCampaignContext } from '@zuilt/campaigns';
import { getProfile } from '@zuilt/identity';
import { cvLocation } from './contacts';
import type { EmploymentType, WorkArrangement } from '@zuilt/campaigns/model';
import { mapOpportunityDbErrors } from './errors';
import { buildMatchProfile, scoreOpportunity, type MatchResult } from './matching';
import {
  DISCOVERY_LIMITS,
  researchCompanies,
  runDiscovery,
  type DiscoveryLimits,
  type DiscoveryOutcome,
  type DiscoveryWriter,
  type ListingPageFetcher,
  type ResearchOutcome,
  type ResearchWriter,
} from './pipeline';
import type { SearchProvider } from './search';

/**
 * Worker side of M8. The work reads as the member who asked (RLS, getCampaignContext)
 * and writes only through the worker-only private.* functions while it holds the
 * job's lease, so a re-claimed job can never write twice and members can never forge
 * results.
 */

export interface LeasedJob {
  id: string;
  leaseToken: string;
}

export interface OpportunityDeps {
  search: SearchProvider;
  pages: ListingPageFetcher;
  /**
   * Phase 4 (find and email): also look for gigs and local businesses and keep contact emails.
   * Location rule: the campaign's (chat-stated) location, else the CV city; none for remote-only.
   */
  findTargets?: boolean;
  limits?: Partial<DiscoveryLimits>;
  sleep?: (ms: number) => Promise<void>;
}

const db = <T>(p: Promise<T>) => mapOpportunityDbErrors(p);

export function createLeaseDiscoveryWriter(sql: Sql, job: LeasedJob): DiscoveryWriter {
  return {
    async begin(provider, queries) {
      const [row] = await db(sql<{ id: string }[]>`
        select private.begin_discovery_run(${job.id}, ${job.leaseToken}, ${provider},
          ${queries}::text[]) as id`);
      return row!.id;
    },
    async record(runId, listing) {
      const [row] = await db(sql<{ r: { status: 'new' | 'duplicate'; id: string } }[]>`
        select private.record_discovered_opportunity(${job.id}, ${job.leaseToken}, ${runId},
          ${sql.json(listing as never)}) as r`);
      return row!.r;
    },
    async match(opportunityId, result) {
      await recordMatch(sql, job, opportunityId, result);
    },
    async finish(runId, status, counts, reason) {
      await db(sql`
        select private.finish_discovery_run(${job.id}, ${job.leaseToken}, ${runId}, ${status},
          ${sql.json(counts as never)}, ${reason})`);
    },
  };
}

export async function recordMatch(
  sql: Sql,
  job: LeasedJob,
  opportunityId: string,
  result: MatchResult,
): Promise<void> {
  await db(sql`
    select private.record_opportunity_match(${job.id}, ${job.leaseToken}, ${opportunityId},
      ${result.score}, ${result.method}, ${sql.json(result.explanation as never)})`);
}

export function createLeaseResearchWriter(
  sql: Sql,
  job: LeasedJob,
  provider: string,
): ResearchWriter {
  return {
    async save(company, notes, query) {
      await db(sql`
        select private.record_company_research(${job.id}, ${job.leaseToken}, ${company.key},
          ${company.name}, ${sql.json(notes as never)}, ${provider}, ${query})`);
    },
  };
}

/** Discovery for one campaign, as the requesting member. */
export async function runCampaignDiscovery(
  sql: Sql,
  actor: UserActor,
  workspaceId: string,
  campaignId: string,
  job: LeasedJob,
  deps: OpportunityDeps,
  signal?: AbortSignal,
): Promise<DiscoveryOutcome> {
  const bundle = await getCampaignContext(sql, actor, workspaceId, campaignId);
  let targets: { location: string | null } | undefined;
  if (deps.findTargets) {
    const c = bundle.campaign;
    const remote =
      (c.workArrangements.length === 1 && c.workArrangements[0] === 'remote') ||
      /^\s*(remote|anywhere|worldwide)\s*$/i.test(c.targetLocation ?? '');
    let location = remote ? null : (c.targetLocation?.trim() ?? null);
    if (!location && !remote) {
      const profile = await getProfile(sql, actor, workspaceId).catch(() => null);
      location = profile ? cvLocation(profile.facts) : null;
    }
    targets = { location };
  }
  return runDiscovery(bundle, {
    search: deps.search,
    pages: deps.pages,
    targets,
    writer: createLeaseDiscoveryWriter(sql, job),
    limits: deps.limits,
    sleep: deps.sleep,
    signal,
  });
}

interface MatchRow {
  id: string;
  title: string;
  company: string | null;
  description: string | null;
  location: string | null;
  work_arrangement: WorkArrangement | null;
  employment_type: EmploymentType | null;
  salary_text: string | null;
  required_skills: string[];
  verification: 'verified' | 'unverified';
}

export interface MatchingOutcome {
  scored: number;
  top: {
    id: string;
    title: string;
    company: string | null;
    score: number;
    recommendation: string;
  }[];
}

/** Re-score the campaign's open opportunities against its current context. */
export async function runCampaignMatching(
  sql: Sql,
  actor: UserActor,
  workspaceId: string,
  campaignId: string,
  job: LeasedJob,
  signal?: AbortSignal,
): Promise<MatchingOutcome> {
  const bundle = await getCampaignContext(sql, actor, workspaceId, campaignId);
  const profile = buildMatchProfile(bundle);
  const rows = await withUserContext(
    sql,
    actor,
    (tx) => tx<MatchRow[]>`
      select id, title, company, description, location, work_arrangement, employment_type,
             salary_text, required_skills, verification
      from public.opportunities
      where campaign_id = ${campaignId} and status <> 'dismissed'
      order by discovered_at desc limit 100`,
  );
  const top: MatchingOutcome['top'] = [];
  for (const r of rows) {
    signal?.throwIfAborted();
    const result = scoreOpportunity(
      {
        title: r.title,
        company: r.company,
        description: r.description,
        location: r.location,
        workArrangement: r.work_arrangement,
        employmentType: r.employment_type,
        salaryText: r.salary_text,
        requiredSkills: r.required_skills,
        verification: r.verification,
      },
      profile,
    );
    await recordMatch(sql, job, r.id, result);
    top.push({
      id: r.id,
      title: r.title,
      company: r.company,
      score: result.score,
      recommendation: result.explanation.recommendation,
    });
  }
  top.sort((a, b) => b.score - a.score);
  return { scored: rows.length, top: top.slice(0, 10) };
}

/** Research the companies behind the campaign's opportunities (and its target companies). */
export async function runCampaignResearch(
  sql: Sql,
  actor: UserActor,
  workspaceId: string,
  campaignId: string,
  job: LeasedJob,
  deps: OpportunityDeps,
  signal?: AbortSignal,
): Promise<ResearchOutcome> {
  const bundle = await getCampaignContext(sql, actor, workspaceId, campaignId);
  const freshDays = deps.limits?.researchFreshDays ?? DISCOVERY_LIMITS.researchFreshDays;
  const { companies, recent } = await withUserContext(sql, actor, async (tx) => {
    const companies = await tx<{ company: string }[]>`
      select company from public.opportunities
      where campaign_id = ${campaignId} and status <> 'dismissed' and company is not null
      order by (status = 'shortlisted') desc, match_score desc nulls last, discovered_at desc
      limit 50`;
    const recent = await tx<{ company_key: string }[]>`
      select company_key from public.company_research
      where workspace_id = ${workspaceId}
        and researched_at > now() - make_interval(days => ${freshDays})`;
    return { companies, recent };
  });
  return researchCompanies(
    [...bundle.campaign.targetCompanies, ...companies.map((c) => c.company)],
    new Set(recent.map((r) => r.company_key)),
    {
      search: deps.search,
      writer: createLeaseResearchWriter(sql, job, deps.search.name),
      limits: deps.limits,
      signal,
    },
  );
}

// ---------------------------------------------------------------------------
// Job handler for manual discovery runs (`opportunity.discovery`)
// ---------------------------------------------------------------------------

export const OPPORTUNITY_DISCOVERY_JOB = 'opportunity.discovery';
export const DISCOVERY_TIMEOUT_MS = 240_000;

export interface DiscoveryJob {
  id: string;
  type: string;
  payload: unknown;
  attempt: number;
  leaseToken?: string;
}

export interface DiscoveryJobContext {
  signal: AbortSignal;
  log: (msg: string, fields?: Record<string, unknown>) => void;
}

const payloadSchema = z.object({ runId: z.uuid(), campaignId: z.uuid() });

/** The requester can no longer read this campaign: stop for good, do not retry. */
export function isAccessError(error: unknown): boolean {
  return (
    error instanceof AppError &&
    (error.code === 'NOT_FOUND' || error.code === 'FORBIDDEN' || error.code === 'UNAUTHENTICATED')
  );
}

/** Called once a run finished (as the requester), e.g. to report it in the campaign's chat. */
export type DiscoveryFinishedHook = (run: {
  actor: UserActor;
  workspaceId: string;
  campaignId: string;
  outcome: DiscoveryOutcome;
}) => Promise<void>;

export function createDiscoveryJobHandler(options: {
  sql: Sql;
  deps: OpportunityDeps;
  timeoutMs?: number;
  onFinished?: DiscoveryFinishedHook;
}) {
  const { sql, deps } = options;
  const timeoutMs = options.timeoutMs ?? DISCOVERY_TIMEOUT_MS;
  return {
    type: OPPORTUNITY_DISCOVERY_JOB,
    async handle(job: DiscoveryJob, ctx: DiscoveryJobContext): Promise<void> {
      if (!job.leaseToken) throw new Error('discovery job claimed without a lease');
      const leased = { id: job.id, leaseToken: job.leaseToken };
      const parsed = payloadSchema.safeParse(job.payload);
      const [run] = parsed.success
        ? await sql<{ workspace_id: string; campaign_id: string; requested_by: string | null }[]>`
            select workspace_id, campaign_id, requested_by from public.opportunity_discovery_runs
            where id = ${parsed.data.runId} and job_id = ${job.id}
              and status in ('queued', 'running')`
        : [];
      if (!run) {
        ctx.log('discovery run no longer open; nothing to do');
        return;
      }
      const abandon = (reason: string) =>
        sql`select private.abandon_discovery_run(${job.id}, ${job.leaseToken!}, ${reason})`;
      if (!run.requested_by) {
        await abandon('access_revoked');
        return;
      }
      const signal = AbortSignal.any([ctx.signal, AbortSignal.timeout(timeoutMs)]);
      try {
        const outcome = await runCampaignDiscovery(
          sql,
          { userId: run.requested_by },
          run.workspace_id,
          run.campaign_id,
          leased,
          deps,
          signal,
        );
        ctx.log('discovery finished', { status: outcome.status, ...outcome.counts });
        if (options.onFinished) {
          // Reporting never fails the run: the results are already stored.
          await options
            .onFinished({
              actor: { userId: run.requested_by },
              workspaceId: run.workspace_id,
              campaignId: run.campaign_id,
              outcome,
            })
            .catch((error: unknown) =>
              ctx.log('discovery report failed', {
                err: error instanceof Error ? error.message : 'unknown',
              }),
            );
        }
      } catch (error) {
        if (isAccessError(error)) {
          await abandon('access_revoked');
          ctx.log('discovery stopped: requester lost access');
          return;
        }
        throw error;
      }
    },
  };
}
