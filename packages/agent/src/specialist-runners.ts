import type { AiProvider } from '@zuilt/ai';
import { getCampaignContext } from '@zuilt/campaigns';
import type { Sql, UserActor } from '@zuilt/db';
import { getProfile, listCvs, listPortfolio, type CvView } from '@zuilt/identity';
import { AppError } from '@zuilt/errors';
import {
  runCampaignDiscovery,
  runCampaignMatching,
  runCampaignResearch,
  UnconfiguredSearchProvider,
  type OpportunityDeps,
} from '@zuilt/opportunities';
import {
  createApplicationSpecialist,
  createCommunicationSpecialist,
} from './application-specialists';
import { assessConversation, getConversation } from './service';
import type { SpecialistName } from './specialists';

/**
 * What each runnable specialist does in the background (M7). Every read runs as the
 * member who made the request, under RLS, inside the conversation's scope — the same
 * boundary the central assistant has. Nothing here calls an AI model or acts on the
 * user's behalf outside ZUILT. M7's specialists analyse the records the user already has;
 * M8's discovery, research and matching specialists search the web through the
 * configured providers and write results only under the job's lease.
 */

export interface SpecialistInput {
  sql: Sql;
  /** The member who asked; the specialist sees exactly what they may see. */
  actor: UserActor;
  workspaceId: string;
  conversationId: string;
  campaignId: string | null;
  /** The queue job and its lease: specialists that store results write under it. */
  job?: { id: string; leaseToken: string };
  signal?: AbortSignal;
}

export interface SpecialistResult {
  summary: string;
  output: Record<string, unknown>;
}

export type SpecialistRunner = (input: SpecialistInput) => Promise<SpecialistResult>;

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const clip = (value: string, max: number) =>
  value.length > max ? `${value.slice(0, max - 1)}…` : value;

/** Context: re-reads the scope and evaluates what the request depends on. */
export const runContextSpecialist: SpecialistRunner = async (input) => {
  const conversation = await getConversation(
    input.sql,
    input.actor,
    input.workspaceId,
    input.conversationId,
  );
  const { assessment } = await assessConversation(input.sql, input.actor, conversation);
  const reqs = assessment.requirements;
  const missing = reqs.filter((r) => r.status !== 'satisfied');
  const blocking = missing.filter((r) => r.blocking);
  const summary =
    reqs.length === 0
      ? 'Checked the context: nothing further is needed for this request.'
      : missing.length === 0
        ? `Checked ${plural(reqs.length, 'requirement')}: all are in place.`
        : `Checked ${plural(reqs.length, 'requirement')}: ${missing.length} still need${
            missing.length === 1 ? 's' : ''
          } your input (${missing
            .slice(0, 3)
            .map((r) => r.label.toLowerCase())
            .join(', ')}${missing.length > 3 ? ', …' : ''})${
            blocking.length ? `, ${blocking.length} blocking` : ''
          }.`;
  return {
    summary: clip(summary, 500),
    output: {
      scope: conversation.campaign ? 'campaign' : 'workspace',
      blocked: assessment.blocked,
      requirements: reqs.map((r) => ({
        key: r.key,
        label: r.label,
        status: r.status,
        blocking: r.blocking,
      })),
    },
  };
};

const cvState = (cv: Pick<CvView, 'currentVersion'>) => {
  const v = cv.currentVersion;
  if (!v || v.uploadStatus !== 'uploaded') return 'upload_unfinished';
  if (v.extractionStatus === 'succeeded') return 'extracted';
  if (v.extractionStatus === 'failed' || v.extractionStatus === 'text_failed')
    return 'extraction_failed';
  if (v.extractionStatus === 'processing') return 'extracting';
  return 'not_extracted';
};

/** CV intelligence: readiness of the CVs in scope and the evidence taken from them. */
export const runCvIntelligenceSpecialist: SpecialistRunner = async (input) => {
  const library = await listCvs(input.sql, input.actor, input.workspaceId);
  let inScope: { cv: CvView; isPrimary: boolean }[];
  let verifiedCvFacts: number;
  let pendingCvFacts: number | null;
  if (input.campaignId) {
    const bundle = await getCampaignContext(
      input.sql,
      input.actor,
      input.workspaceId,
      input.campaignId,
    );
    const byId = new Map(library.map((cv) => [cv.id, cv]));
    inScope = bundle.campaign.cvs.flatMap((c) => {
      const cv = byId.get(c.cvId);
      return cv ? [{ cv, isPrimary: c.isPrimary }] : [];
    });
    verifiedCvFacts = bundle.identityFacts.filter((f) => f.source === 'cv').length;
    // Pending suggestions belong to the profile review queue, not to one campaign.
    pendingCvFacts = null;
  } else {
    const profile = await getProfile(input.sql, input.actor, input.workspaceId);
    inScope = library.map((cv) => ({ cv, isPrimary: false }));
    verifiedCvFacts = profile.facts.filter((f) => f.source === 'cv').length;
    pendingCvFacts = profile.pending.filter((f) => f.source === 'cv').length;
  }

  const cvs = inScope.map(({ cv, isPrimary }) => ({
    id: cv.id,
    title: cv.title,
    isPrimary,
    version: cv.currentVersion?.versionNumber ?? null,
    state: cvState(cv),
    extractedFactCount: cv.currentVersion?.extractedFactCount ?? null,
  }));
  const extracted = cvs.filter((c) => c.state === 'extracted').length;
  const parts: string[] = [];
  if (cvs.length === 0) {
    parts.push(
      input.campaignId
        ? 'This campaign has no CV selected yet.'
        : 'No CV has been added yet. Attach one in the chat.',
    );
  } else {
    const primary = cvs.find((c) => c.isPrimary);
    parts.push(
      `${plural(cvs.length, input.campaignId ? 'CV selected' : 'CV', input.campaignId ? 'CVs selected' : 'CVs')}, ${extracted} with extracted details.`,
    );
    if (primary) parts.push(`Primary: “${clip(primary.title, 80)}”.`);
    const unfinished = cvs.filter((c) => c.state !== 'extracted').length;
    if (unfinished) parts.push(`${plural(unfinished, 'CV')} still need processing or a retry.`);
  }
  parts.push(`${plural(verifiedCvFacts, 'CV fact')} confirmed for use.`);
  if (pendingCvFacts) parts.push(`${plural(pendingCvFacts, 'CV fact')} await your review.`);
  return {
    summary: clip(parts.join(' '), 500),
    output: {
      scope: input.campaignId ? 'campaign' : 'workspace',
      cvs: cvs.slice(0, 25),
      verifiedCvFacts,
      pendingCvFacts,
    },
  };
};

/** Portfolio: sources and projects on file (in a campaign: reuse-authorised only). */
export const runPortfolioSpecialist: SpecialistRunner = async (input) => {
  if (input.campaignId) {
    const bundle = await getCampaignContext(
      input.sql,
      input.actor,
      input.workspaceId,
      input.campaignId,
    );
    const projects = bundle.portfolioProjects;
    return {
      summary:
        projects.length === 0
          ? 'No portfolio projects are authorised for reuse in this campaign.'
          : clip(
              `${plural(projects.length, 'portfolio project')} authorised for this campaign: ${projects
                .slice(0, 3)
                .map((p) => clip(p.name, 60))
                .join(', ')}${projects.length > 3 ? ', …' : ''}.`,
              500,
            ),
      output: {
        scope: 'campaign',
        projects: projects.slice(0, 25).map((p) => ({
          id: p.id,
          name: p.name,
          technologies: p.technologies.slice(0, 10),
        })),
      },
    };
  }
  const sources = await listPortfolio(input.sql, input.actor, input.workspaceId);
  const projects = sources.flatMap((s) => s.projects);
  const confirmed = projects.filter((p) => p.status === 'confirmed').length;
  const suggested = projects.filter((p) => p.status === 'suggested').length;
  const failed = sources.filter((s) => s.status === 'failed' || s.status === 'blocked').length;
  const parts =
    sources.length === 0
      ? ['No portfolio links have been added yet.']
      : [
          `${plural(sources.length, 'portfolio link')}: ${plural(confirmed, 'confirmed project')}, ${plural(suggested, 'suggested project')} awaiting review.`,
          ...(failed ? [`${plural(failed, 'link')} could not be read.`] : []),
          `${sources.filter((s) => s.reuseAuthorized).length} authorised for reuse in campaigns.`,
        ];
  return {
    summary: clip(parts.join(' '), 500),
    output: {
      scope: 'workspace',
      sources: sources.slice(0, 25).map((s) => ({
        id: s.id,
        host: s.host,
        status: s.status,
        reuseAuthorized: s.reuseAuthorized,
      })),
      confirmedProjects: confirmed,
      suggestedProjects: suggested,
    },
  };
};

// ---------------------------------------------------------------------------
// M8: discovery, research and matching (one campaign each)
// ---------------------------------------------------------------------------

const NEEDS_CAMPAIGN = (what: string): SpecialistResult => ({
  summary: `${what} works inside a campaign. Ask from a campaign’s conversation so ZUILT knows the target role, location and preferences.`,
  output: { scope: 'workspace', status: 'needs_campaign' },
});

/** Limits and "already running" answers are reported plainly instead of failing the step. */
const SOFT_REASONS = new Set([
  'discovery_in_progress',
  'discovery_rate_limited',
  'workspace_discovery_rate_limited',
  'campaign_not_active',
]);

function softStop(error: unknown): SpecialistResult | null {
  if (!(error instanceof AppError)) return null;
  const reason = (error.details as { reason?: string } | undefined)?.reason;
  if (!reason || !SOFT_REASONS.has(reason)) return null;
  return { summary: clip(error.message, 500), output: { status: 'not_started', reason } };
}

const requireJob = (input: SpecialistInput) => {
  if (!input.job) throw new Error('this specialist needs its queue job lease');
  return input.job;
};

const SEARCH_FAILURE_COPY: Record<string, string> = {
  search_rate_limited: 'the search provider is rate limiting requests',
  search_timeout: 'the search provider did not answer in time',
  search_failed: 'the search provider returned an error',
};

export function createDiscoverySpecialist(deps: OpportunityDeps): SpecialistRunner {
  return async (input) => {
    if (!input.campaignId) return NEEDS_CAMPAIGN('Opportunity discovery');
    let outcome;
    try {
      outcome = await runCampaignDiscovery(
        input.sql,
        input.actor,
        input.workspaceId,
        input.campaignId,
        requireJob(input),
        deps,
        input.signal,
      );
    } catch (error) {
      const soft = softStop(error);
      if (soft) return soft;
      throw error;
    }
    const { counts } = outcome;
    const base = { scope: 'campaign', runId: outcome.runId, status: outcome.status, counts };
    if (outcome.status === 'not_configured') {
      return {
        summary:
          'Opportunity search is not configured on this deployment yet, so nothing was searched. No listings were invented.',
        output: base,
      };
    }
    if (outcome.status === 'failed') {
      return {
        summary: `Could not search for opportunities: ${
          SEARCH_FAILURE_COPY[outcome.reason ?? ''] ?? 'the search failed'
        }. Nothing was stored.`,
        output: { ...base, reason: outcome.reason },
      };
    }
    const best = outcome.top[0];
    const setAside = counts.invalid + counts.excluded;
    const parts = [
      `Searched ${plural(outcome.queries.length, 'query', 'queries')}: ${plural(counts.new, 'new opportunity', 'new opportunities')}, ${plural(counts.duplicates, 'duplicate')}${setAside ? `, ${setAside} set aside (not listings, unreadable or excluded)` : ''}.`,
    ];
    if (best) {
      parts.push(
        `Best match: “${clip(best.title, 80)}”${best.company ? ` at ${clip(best.company, 60)}` : ''} (${best.score}/100, rule-based estimate).`,
      );
    }
    if (counts.new > 0 && outcome.top.every((t) => t.verification === 'unverified')) {
      parts.push('Listing pages were not opened, so details come from search results only.');
    }
    return {
      summary: clip(parts.join(' '), 500),
      output: { ...base, top: outcome.top.slice(0, 5) },
    };
  };
}

export function createResearchSpecialist(deps: OpportunityDeps): SpecialistRunner {
  return async (input) => {
    if (!input.campaignId) return NEEDS_CAMPAIGN('Company research');
    const outcome = await runCampaignResearch(
      input.sql,
      input.actor,
      input.workspaceId,
      input.campaignId,
      requireJob(input),
      deps,
      input.signal,
    );
    const output = { scope: 'campaign', ...outcome };
    if (outcome.status === 'not_configured') {
      return {
        summary:
          'Company research needs the search provider, which is not configured on this deployment yet. Nothing was researched.',
        output,
      };
    }
    if (outcome.status === 'failed') {
      return {
        summary: `Could not research companies: ${
          SEARCH_FAILURE_COPY[outcome.reason ?? ''] ?? 'the search failed'
        }.`,
        output,
      };
    }
    const done = outcome.researched;
    const summary =
      done.length === 0
        ? outcome.skipped > 0
          ? `The companies in this campaign were researched recently (${outcome.skipped}); nothing new to add.`
          : 'There are no companies to research yet. Find opportunities first, or add target companies to the campaign.'
        : `Researched ${plural(done.length, 'company', 'companies')}: ${done
            .slice(0, 4)
            .map((d) => clip(d.company, 50))
            .join(
              ', ',
            )}${done.length > 4 ? ', …' : ''}. Notes link to their sources and are unverified.`;
    return { summary: clip(summary, 500), output };
  };
}

export const runMatchingSpecialist: SpecialistRunner = async (input) => {
  if (!input.campaignId) return NEEDS_CAMPAIGN('Opportunity matching');
  const outcome = await runCampaignMatching(
    input.sql,
    input.actor,
    input.workspaceId,
    input.campaignId,
    requireJob(input),
    input.signal,
  );
  if (outcome.scored === 0) {
    return {
      summary:
        'No stored opportunities to match yet. Opportunities found by discovery are scored as they are stored.',
      output: { scope: 'campaign', scored: 0, top: [] },
    };
  }
  const best = outcome.top[0]!;
  const pursue = outcome.top.filter((t) => t.recommendation === 'pursue').length;
  return {
    summary: clip(
      `Re-scored ${plural(outcome.scored, 'opportunity', 'opportunities')} against this campaign (rule-based estimates, not guarantees). ${pursue} look worth pursuing; best: “${clip(best.title, 80)}” (${best.score}/100).`,
      500,
    ),
    output: { scope: 'campaign', scored: outcome.scored, top: outcome.top.slice(0, 5) },
  };
};

/**
 * The full runner set, wired to the deployment's search provider, page fetcher and AI
 * provider (application drafts; null = drafts are reported as not configured).
 */
export function createSpecialistRunners(
  deps: OpportunityDeps,
  options: { ai?: AiProvider | null } = {},
): Partial<Record<SpecialistName, SpecialistRunner>> {
  const ai = options.ai ?? null;
  return {
    context: runContextSpecialist,
    cv_intelligence: runCvIntelligenceSpecialist,
    portfolio: runPortfolioSpecialist,
    discovery: createDiscoverySpecialist(deps),
    research: createResearchSpecialist(deps),
    matching: runMatchingSpecialist,
    application: createApplicationSpecialist(ai),
    communication: createCommunicationSpecialist(ai),
  };
}

/** Runners with no external providers configured (honest "not configured" results). */
export const SPECIALIST_RUNNERS = createSpecialistRunners({
  search: new UnconfiguredSearchProvider(),
  pages: {
    configured: false,
    fetch: () => Promise.reject(new Error('page fetching is not configured')),
  },
});
