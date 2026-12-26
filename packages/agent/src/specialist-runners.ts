import { getCampaignContext } from '@zuilt/campaigns';
import type { Sql, UserActor } from '@zuilt/db';
import { getProfile, listCvs, listPortfolio, type CvView } from '@zuilt/identity';
import { assessConversation, getConversation } from './service';
import type { SpecialistName } from './specialists';

/**
 * What each runnable specialist does in the background (M7). Every read runs as the
 * member who made the request, under RLS, inside the conversation's scope — the same
 * boundary the central assistant has. Nothing here calls an AI model or acts outside
 * ZUILT: these specialists analyse the records the user already has and report plainly
 * what they found. Later milestones add specialists that discover, match and draft.
 */

export interface SpecialistInput {
  sql: Sql;
  /** The member who asked; the specialist sees exactly what they may see. */
  actor: UserActor;
  workspaceId: string;
  conversationId: string;
  campaignId: string | null;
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
        : 'There are no CVs in the CV Library yet.',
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

export const SPECIALIST_RUNNERS: Partial<Record<SpecialistName, SpecialistRunner>> = {
  context: runContextSpecialist,
  cv_intelligence: runCvIntelligenceSpecialist,
  portfolio: runPortfolioSpecialist,
};
