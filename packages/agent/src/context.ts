import type { Sql, UserActor } from '@zuilt/db';
import {
  getCampaignContext,
  listCampaigns,
  type CampaignContextBundle,
  type CampaignView,
} from '@zuilt/campaigns';
import { getProfile, listCvs, type CvView, type FactView } from '@zuilt/identity';

/**
 * Context retrieval (spec §6 "Sources of context", §6.1 step 3). Everything is read as
 * the signed-in user under RLS, so the agent can only ever see what that user may see:
 *
 *  - campaign conversations: `getCampaignContext()` — the campaign, its own context and
 *    facts, verified identity facts and reuse-authorised portfolio projects. Never
 *    another campaign's data, never unverified identity suggestions.
 *  - workspace conversations: the professional profile (verified facts; unverified
 *    suggestions are only counted), the CV library and a list of campaigns.
 */

export interface CvSummary {
  id: string;
  title: string;
  ready: boolean;
  version: string | null;
}

export interface CampaignSummary {
  id: string;
  name: string;
  targetRole: string;
  status: CampaignView['status'];
}

export type AgentContext =
  | {
      scope: 'campaign';
      workspaceId: string;
      campaign: CampaignContextBundle;
      cvs: CvSummary[];
    }
  | {
      scope: 'workspace';
      workspaceId: string;
      facts: FactView[];
      pendingSuggestions: number;
      cvs: CvSummary[];
      campaigns: CampaignSummary[];
    };

export const toCvSummary = (cv: CvView): CvSummary => ({
  id: cv.id,
  title: cv.title,
  ready: cv.currentVersion?.uploadStatus === 'uploaded',
  version: cv.currentVersion
    ? `v${cv.currentVersion.versionNumber} · ${cv.currentVersion.originalFilename}`
    : null,
});

export const toCampaignSummary = (c: CampaignView): CampaignSummary => ({
  id: c.id,
  name: c.name,
  targetRole: c.targetRole,
  status: c.status,
});

export async function retrieveAgentContext(
  sql: Sql,
  actor: UserActor,
  workspaceId: string,
  campaignId: string | null,
): Promise<AgentContext> {
  const cvs = (await listCvs(sql, actor, workspaceId)).map(toCvSummary);
  if (campaignId) {
    const campaign = await getCampaignContext(sql, actor, workspaceId, campaignId);
    return { scope: 'campaign', workspaceId, campaign, cvs };
  }
  const [profile, campaigns] = await Promise.all([
    getProfile(sql, actor, workspaceId),
    listCampaigns(sql, actor, workspaceId, 'current'),
  ]);
  return {
    scope: 'workspace',
    workspaceId,
    facts: profile.facts,
    pendingSuggestions: profile.pending.length,
    cvs,
    campaigns: campaigns.map(toCampaignSummary),
  };
}

// ---------------------------------------------------------------------------
// Rendering for the model prompt
// ---------------------------------------------------------------------------

/** The ids the model may cite; anything else it "references" is dropped. */
export function referenceableIds(ctx: AgentContext): Map<string, ReferenceType> {
  const ids = new Map<string, ReferenceType>();
  for (const cv of ctx.cvs) ids.set(cv.id, 'cv');
  if (ctx.scope === 'campaign') {
    const b = ctx.campaign;
    ids.set(b.campaign.id, 'campaign');
    for (const f of [...b.campaignFacts, ...b.identityFacts]) ids.set(f.id, 'fact');
    for (const c of b.context) ids.set(c.id, 'context');
  } else {
    for (const f of ctx.facts) ids.set(f.id, 'fact');
    for (const c of ctx.campaigns) ids.set(c.id, 'campaign');
  }
  return ids;
}

export type ReferenceType = 'cv' | 'campaign' | 'fact' | 'context';

const clip = (value: string, max: number) =>
  value.length > max ? `${value.slice(0, max - 1)}…` : value;

const factLine = (f: FactView) =>
  `- [fact ${f.id}] ${f.category}: ${clip(f.label, 300)} (${
    f.verificationStatus === 'user_verified' ? 'verified by the user' : 'provided by the user'
  })`;

/**
 * A compact, plainly labelled text rendering of the retrieved context. Every record
 * says where it came from and whether it is verified; the budget caps the size so a
 * large profile cannot crowd out the conversation.
 */
export function renderContextForPrompt(ctx: AgentContext, budget = 12_000): string {
  const lines: string[] = [];
  const cvLines = ctx.cvs.map(
    (cv) =>
      `- [cv ${cv.id}] ${clip(cv.title, 120)}${cv.version ? ` (${cv.version})` : ''}${
        cv.ready ? '' : ' — upload not finished'
      }`,
  );
  if (ctx.scope === 'campaign') {
    const { campaign: c, context, campaignFacts, identityFacts, portfolioProjects } = ctx.campaign;
    lines.push(`SCOPE: campaign [campaign ${c.id}] "${c.name}" (status: ${c.status})`);
    lines.push('CAMPAIGN SETTINGS (entered by the user):');
    lines.push(`- target role: ${c.targetRole}`);
    if (c.targetIndustry) lines.push(`- target industry: ${c.targetIndustry}`);
    lines.push(`- target location: ${c.targetLocation ?? 'not set'}`);
    lines.push(
      `- work arrangements: ${c.workArrangements.length ? c.workArrangements.join(', ') : 'not set'}`,
    );
    if (c.employmentTypes.length) lines.push(`- employment types: ${c.employmentTypes.join(', ')}`);
    lines.push(`- experience level: ${c.experienceLevel ?? 'not set'}`);
    lines.push(
      `- salary: ${
        c.salary
          ? `${c.salary.min ?? '?'}–${c.salary.max ?? '?'} ${c.salary.currency} per ${c.salary.period}`
          : 'not set'
      }`,
    );
    for (const [label, list] of [
      ['target companies', c.targetCompanies],
      ['excluded companies', c.excludedCompanies],
      ['excluded industries', c.excludedIndustries],
      ['required skills', c.requiredSkills],
      ['preferred skills', c.preferredSkills],
    ] as const) {
      if (list.length) lines.push(`- ${label}: ${list.join(', ')}`);
    }
    if (c.instructions) lines.push(`- instructions: ${clip(c.instructions, 1500)}`);
    lines.push(
      `- automation: ${c.automation.mode} (nothing external happens in this version either way)`,
    );
    lines.push(
      `CAMPAIGN CVS: ${
        c.cvs.length
          ? c.cvs
              .map((cv) => `[cv ${cv.cvId}] ${cv.title}${cv.isPrimary ? ' (primary)' : ''}`)
              .join('; ')
          : 'none selected'
      }`,
    );
    lines.push('CAMPAIGN CONTEXT:');
    if (context.length === 0) lines.push('- none');
    for (const x of context) {
      const status =
        x.verificationStatus === 'ai_inferred_unverified'
          ? 'UNVERIFIED assistant suggestion — do not treat as fact'
          : x.verificationStatus === 'user_verified'
            ? 'confirmed by the user'
            : 'provided by the user';
      lines.push(`- [context ${x.id}] ${x.kind}: ${clip(x.body, 500)} (${status})`);
    }
    lines.push('CAMPAIGN-ONLY FACTS:');
    if (campaignFacts.length === 0) lines.push('- none');
    lines.push(...campaignFacts.map(factLine));
    lines.push('PROFILE FACTS THIS CAMPAIGN MAY USE:');
    if (identityFacts.length === 0) lines.push('- none');
    lines.push(...identityFacts.map(factLine));
    if (portfolioProjects.length) {
      lines.push('PORTFOLIO PROJECTS (reuse authorised):');
      for (const p of portfolioProjects) lines.push(`- ${clip(p.name, 200)}`);
    }
    lines.push('CV LIBRARY:');
    lines.push(...(cvLines.length ? cvLines : ['- empty']));
  } else {
    lines.push('SCOPE: workspace (professional identity)');
    lines.push('PROFILE FACTS (provided or verified by the user):');
    if (ctx.facts.length === 0) lines.push('- none');
    lines.push(...ctx.facts.map(factLine));
    lines.push(
      `UNVERIFIED SUGGESTIONS awaiting the user's review: ${ctx.pendingSuggestions} (not shown; never treat as fact)`,
    );
    lines.push('CV LIBRARY:');
    lines.push(...(cvLines.length ? cvLines : ['- empty']));
    lines.push('CAMPAIGNS:');
    if (ctx.campaigns.length === 0) lines.push('- none');
    for (const c of ctx.campaigns) {
      lines.push(`- [campaign ${c.id}] "${clip(c.name, 120)}" — ${c.targetRole} (${c.status})`);
    }
  }
  let out = '';
  for (const line of lines) {
    if (out.length + line.length + 1 > budget) {
      out += '- … (more context omitted for length)\n';
      break;
    }
    out += `${line}\n`;
  }
  return out.trimEnd();
}
