import { listApplications, listApprovals, type ApplicationSummary } from '@zuilt/applications';
import { listCampaigns, type CampaignView } from '@zuilt/campaigns';
import { AUTOMATION_MODE_COPY } from '@zuilt/campaigns/model';
import type { Sql, UserActor } from '@zuilt/db';
import { listCvs } from '@zuilt/identity';

/**
 * The opening briefing (personal-assistant behaviour): what needs the member now, built
 * by rules from their own records — no AI, so it is always accurate, free and instant.
 * Shown on a new chat and given to the assistant as context.
 */

export const FOLLOW_UP_AFTER_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface BriefingApproval {
  id: string;
  applicationId: string;
  actionType: string;
  opportunityTitle: string | null;
  company: string | null;
  campaignName: string | null;
  requestedAt: string;
}

export interface BriefingApplication {
  id: string;
  title: string;
  company: string | null;
  campaignName: string;
  stage: ApplicationSummary['stage'];
  /** Whole days since it was applied for (follow-ups) or last changed (drafts). */
  days: number;
}

export interface BriefingCampaign {
  id: string;
  name: string;
  status: CampaignView['status'];
  automation: string;
  autopilot: boolean;
  opportunities: number | null;
  applications: number | null;
}

export interface BriefingStep {
  /** Short label for the chip. */
  label: string;
  /** What the chip sends to the assistant when clicked. */
  prompt: string;
}

export interface Briefing {
  generatedAt: string;
  scope: { type: 'workspace' } | { type: 'campaign'; campaignId: string };
  pendingApprovals: BriefingApproval[];
  followUps: BriefingApplication[];
  draftsToFinish: BriefingApplication[];
  readyToApply: BriefingApplication[];
  campaigns: BriefingCampaign[];
  cvCount: number;
  nextSteps: BriefingStep[];
}

const daysSince = (iso: string | null, now: number) =>
  iso ? Math.max(0, Math.floor((now - new Date(iso).getTime()) / DAY_MS)) : 0;

const toItem = (a: ApplicationSummary, days: number): BriefingApplication => ({
  id: a.id,
  title: a.opportunity.title,
  company: a.opportunity.company,
  campaignName: a.campaignName,
  stage: a.stage,
  days,
});

/** Pure: turn records into the briefing (unit-tested without a database). */
export function composeBriefing(input: {
  now: Date;
  campaignId: string | null;
  approvals: BriefingApproval[];
  applications: ApplicationSummary[];
  campaigns: CampaignView[];
  cvCount: number;
}): Briefing {
  const now = input.now.getTime();
  const inScope = <T extends { campaignId: string }>(x: T) =>
    input.campaignId === null || x.campaignId === input.campaignId;
  const apps = input.applications.filter(inScope);
  const followUps = apps
    .filter(
      (a) =>
        a.stage === 'applied' &&
        daysSince(a.appliedAt ?? a.stageChangedAt, now) >= FOLLOW_UP_AFTER_DAYS &&
        a.pendingApprovals === 0 &&
        !a.documents.some((d) => d.kind === 'follow_up_message'),
    )
    .map((a) => toItem(a, daysSince(a.appliedAt ?? a.stageChangedAt, now)))
    .sort((x, y) => y.days - x.days);
  const draftsToFinish = apps
    .filter((a) => a.stage === 'draft')
    .map((a) => toItem(a, daysSince(a.updatedAt, now)));
  const readyToApply = apps
    .filter((a) => a.stage === 'approved')
    .map((a) => toItem(a, daysSince(a.stageChangedAt, now)));
  const campaigns = input.campaigns
    .filter((c) => input.campaignId === null || c.id === input.campaignId)
    .map((c) => ({
      id: c.id,
      name: c.name,
      status: c.status,
      automation: AUTOMATION_MODE_COPY[c.automation.mode].label,
      autopilot: c.automation.mode !== 'approval_required',
      opportunities: c.progress.opportunitiesDiscovered,
      applications: c.progress.applicationsPrepared,
    }));

  const steps: BriefingStep[] = [];
  const n = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;
  if (input.approvals.length > 0) {
    steps.push({
      label: `Review ${n(input.approvals.length, 'approval', 'approvals')}`,
      prompt: 'Walk me through my pending approvals.',
    });
  }
  if (followUps.length > 0) {
    const first = followUps[0]!;
    steps.push({
      label: `Follow up on ${first.title}${first.company ? ` at ${first.company}` : ''}`,
      prompt: `Draft a follow-up for my application to ${first.title}${
        first.company ? ` at ${first.company}` : ''
      }.`,
    });
  }
  if (readyToApply.length > 0) {
    steps.push({
      label: `${n(readyToApply.length, 'application is', 'applications are')} approved`,
      prompt: 'Which of my approved applications should I send first, and what is left to do?',
    });
  }
  if (draftsToFinish.length > 0) {
    steps.push({
      label: `Finish ${n(draftsToFinish.length, 'draft', 'drafts')}`,
      prompt: 'Help me finish my draft applications.',
    });
  }
  if (input.cvCount === 0) {
    steps.push({
      label: 'Add your CV',
      prompt: 'I have not uploaded a CV yet. What should I do first?',
    });
  }
  if (campaigns.length === 0 && input.campaignId === null) {
    steps.push({
      label: 'Start a campaign',
      prompt: 'Help me set up my first job campaign.',
    });
  }
  const quiet = campaigns.find((c) => c.status === 'active' && !c.opportunities);
  if (quiet) {
    steps.push({
      label: `Find roles for ${quiet.name}`,
      prompt: `Find opportunities for my ${quiet.name} campaign.`,
    });
  }

  return {
    generatedAt: input.now.toISOString(),
    scope:
      input.campaignId === null
        ? { type: 'workspace' }
        : { type: 'campaign', campaignId: input.campaignId },
    pendingApprovals: input.approvals,
    followUps,
    draftsToFinish,
    readyToApply,
    campaigns,
    cvCount: input.cvCount,
    nextSteps: steps.slice(0, 4),
  };
}

/** The member's briefing for the workspace, or for one campaign (RLS everywhere). */
export async function buildBriefing(
  sql: Sql,
  actor: UserActor,
  workspaceId: string,
  campaignId: string | null,
  now = new Date(),
): Promise<Briefing> {
  const [approvals, applications, campaigns, cvs] = await Promise.all([
    listApprovals(sql, actor, workspaceId, { filter: 'pending', limit: 50 }),
    listApplications(sql, actor, workspaceId, {
      filter: 'active',
      campaignId,
      limit: 200,
    }),
    listCampaigns(sql, actor, workspaceId, 'current'),
    listCvs(sql, actor, workspaceId),
  ]);
  return composeBriefing({
    now,
    campaignId,
    approvals: approvals
      .filter((a) => a.canDecide && (campaignId === null || a.campaignId === campaignId))
      .map((a) => ({
        id: a.id,
        applicationId: a.applicationId,
        actionType: a.actionType,
        opportunityTitle: a.opportunityTitle ?? null,
        company: a.company ?? null,
        campaignName: a.campaignName ?? null,
        requestedAt: a.requestedAt,
      })),
    applications,
    campaigns,
    cvCount: cvs.length,
  });
}

/** Compact text for the assistant's context. */
export function renderBriefingForPrompt(b: Briefing): string {
  const lines = ['BRIEFING (computed by ZUILT from the member’s records just now):'];
  lines.push(`- pending approvals the member can decide: ${b.pendingApprovals.length}`);
  for (const a of b.pendingApprovals.slice(0, 5)) {
    lines.push(
      `  - [approval ${a.id}] ${a.actionType} for [application ${a.applicationId}] ${a.opportunityTitle ?? ''}${a.company ? ` at ${a.company}` : ''}`,
    );
  }
  // Wording without template numbers: the reply grounding treats this text as evidence.
  lines.push(`- applied a week or more ago with no follow-up drafted: ${b.followUps.length}`);
  for (const a of b.followUps.slice(0, 5)) {
    lines.push(
      `  - [application ${a.id}] ${a.title}${a.company ? ` at ${a.company}` : ''} (${a.days} days)`,
    );
  }
  lines.push(`- drafts not finished: ${b.draftsToFinish.length}`);
  for (const a of b.draftsToFinish.slice(0, 5)) {
    lines.push(`  - [application ${a.id}] ${a.title}${a.company ? ` at ${a.company}` : ''}`);
  }
  lines.push(`- approved, not yet marked applied: ${b.readyToApply.length}`);
  for (const a of b.readyToApply.slice(0, 5)) {
    lines.push(`  - [application ${a.id}] ${a.title}${a.company ? ` at ${a.company}` : ''}`);
  }
  lines.push(`- CVs in the library: ${b.cvCount}`);
  lines.push('- campaigns:');
  if (b.campaigns.length === 0) lines.push('  - none');
  for (const c of b.campaigns) {
    lines.push(
      `  - [campaign ${c.id}] "${c.name}" ${c.status}, ${c.automation}${c.autopilot ? ' (Autopilot: ZUILT may do in-app work on this campaign without asking; still audited)' : ' (ask first)'}, opportunities ${c.opportunities ?? 0}, applications ${c.applications ?? 0}`,
    );
  }
  return lines.join('\n');
}
