import { z } from 'zod';
import type { AiProvider, AiResponseSchema, AiToolDeclaration } from '@zuilt/ai';
import {
  cancelFollowUp,
  createApplication,
  generateApplicationDocument,
  generateDocumentInput,
  getApplication,
  listApplications,
  listApprovals,
  requestApproval,
  scheduleFollowUp,
  scheduleFollowUpInput,
  setApplicationStage,
  updateApplicationNotes,
  ACTION_COPY,
  DOCUMENT_KINDS,
  DOCUMENT_KIND_COPY,
  MESSAGE_CHANNELS,
  STAGE_COPY,
  TRACKING_STAGES,
  type ApplicationDetail,
} from '@zuilt/applications';
import {
  createCampaign,
  createCampaignInput,
  getCampaign,
  getCampaignContext,
  listCampaigns,
  setCampaignCvs,
  setCampaignStatus,
  updateCampaign,
  updateCampaignInput,
} from '@zuilt/campaigns';
import {
  CAMPAIGN_EXPERIENCE_LEVELS,
  EMPLOYMENT_TYPES,
  EXTERNAL_ACTION_TYPES,
  WORK_ARRANGEMENTS,
  type ExternalActionType,
} from '@zuilt/campaigns/model';
import type { Sql, UserActor } from '@zuilt/db';
import { AppError } from '@zuilt/errors';
import { getProfile, listCvs } from '@zuilt/identity';
import type { CampaignView } from '@zuilt/campaigns';
import { listCampaignOpportunities } from '@zuilt/opportunities';
import { GroundingIndex } from '@zuilt/identity';
import { agentCall } from '../service';
import { buildBriefing } from './briefing';
import {
  memberCvLocation,
  remoteOnly,
  resolveSearchLocation,
  startCampaignRun,
  type RunStart,
} from './chat-campaign';
import { deleteMemory, listMemories } from './memory';
import { getOutreachStatus, sentTodayLine } from './outreach';

/**
 * The assistant's tools (personal-assistant agent).
 *
 *  - `read` tools look things up for the member under RLS and inside the conversation's
 *    context boundary (a campaign conversation sees only its own campaign). They run at
 *    once.
 *  - `action` tools change data. They never run when the model calls them: the engine
 *    records a proposal (private.propose_agent_action) and shows a confirm card. They run
 *    only after the member confirms, or straight away when the database finds the action's
 *    campaign on Autopilot. Either way every step is audited.
 *  - Nothing here sends anything outside ZUILT. `request_send_approval` and
 *    `propose_follow_up` create M9 approval records; sending is executed later (M10) and
 *    only for approved approvals.
 */

export interface AssistantToolContext {
  sql: Sql;
  actor: UserActor;
  ai: AiProvider;
  workspaceId: string;
  conversationId: string;
  /** The conversation's campaign (context boundary), or null for a workspace conversation. */
  campaignId: string | null;
  /** Everything the member wrote in this conversation (destination grounding). */
  userText: string;
}

/** Refusal the model is told about (never an exception the member sees). */
export class ToolRefusal extends Error {
  constructor(
    readonly reason: string,
    message: string,
  ) {
    super(message);
    this.name = 'ToolRefusal';
  }
}

interface BaseTool<I> {
  name: string;
  /** Short present-tense label shown while it runs ("Looking at your applications"). */
  label: string;
  description: string;
  parameters: AiResponseSchema;
  scopes: ReadonlyArray<'workspace' | 'campaign'>;
  input: z.ZodType<I>;
}

export interface ReadTool<I = unknown> extends BaseTool<I> {
  kind: 'read';
  run(args: I, ctx: AssistantToolContext): Promise<unknown>;
}

export interface ActionPlan {
  /** One line for the confirm card and the audit log. */
  summary: string;
  campaignId: string | null;
  applicationId: string | null;
}

export interface ActionOutcome {
  /** What happened, for the chat ("Created the campaign “Frontend roles”"). */
  message: string;
  result: Record<string, unknown>;
  /** Where the member can see the result. */
  link?: string;
}

export interface ActionTool<I = unknown> extends BaseTool<I> {
  kind: 'action';
  /** Changes only this chat's own search settings: runs at once, no confirm card (still audited). */
  chatCampaign?: boolean;
  /** Validate against live data, enforce scope, resolve names. Throws ToolRefusal. */
  plan(args: I, ctx: AssistantToolContext): Promise<ActionPlan>;
  /** Detail lines for the confirm card (pure). */
  describe(args: I): string[];
  execute(args: I, ctx: AssistantToolContext): Promise<ActionOutcome>;
}

export type AssistantTool = ReadTool | ActionTool;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const S = (description: string) => ({ type: 'STRING', description });
const ARR = (description: string, items: Record<string, unknown> = { type: 'STRING' }) => ({
  type: 'ARRAY',
  description,
  items,
});
const ENUM = (values: readonly string[], description: string) => ({
  type: 'STRING',
  enum: [...values],
  description,
});

const clip = (v: string | null | undefined, max: number) =>
  !v ? v : v.length > max ? `${v.slice(0, max - 1)}…` : v;

/** The campaign a tool may act on: the conversation's own, or any in a workspace chat. */
function scopedCampaign(ctx: AssistantToolContext, campaignId: string | undefined | null): string {
  if (ctx.campaignId) {
    if (campaignId && campaignId !== ctx.campaignId) {
      throw new ToolRefusal(
        'outside_context',
        'This conversation is about one campaign; it cannot act on another campaign.',
      );
    }
    return ctx.campaignId;
  }
  if (!campaignId) throw new ToolRefusal('missing_campaign', 'Say which campaign (campaignId).');
  return campaignId;
}

async function scopedApplication(
  ctx: AssistantToolContext,
  applicationId: string,
): Promise<ApplicationDetail> {
  const detail = await getApplication(ctx.sql, ctx.actor, ctx.workspaceId, applicationId, {
    aiConfigured: ctx.ai.isConfigured(),
  });
  if (ctx.campaignId && detail.application.campaignId !== ctx.campaignId) {
    throw new ToolRefusal(
      'outside_context',
      'That application belongs to another campaign than this conversation.',
    );
  }
  return detail;
}

const appName = (d: ApplicationDetail) =>
  `${d.opportunity.title}${d.opportunity.company ? ` at ${d.opportunity.company}` : ''}`;

/** Email addresses, links and handles are never guessed: they must be the member's words. */
function requireUserDestination(ctx: AssistantToolContext, destination: string) {
  if (!new GroundingIndex(ctx.userText).has(destination)) {
    throw new ToolRefusal(
      'destination_not_from_user',
      'Ask the member for the exact email address or profile link; never guess or reuse one they did not type in this conversation.',
    );
  }
}

const uuid = z.uuid();
const line = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    // eslint-disable-next-line no-control-regex -- refusing control characters is the point
    .refine((v) => !/[\u0000-\u001F\u007F]/.test(v), 'Invalid characters');

// ---------------------------------------------------------------------------
// Read tools
// ---------------------------------------------------------------------------

const getBriefingTool: ReadTool<{ campaignId?: string }> = {
  kind: 'read',
  name: 'get_briefing',
  label: 'Checking what needs you',
  description:
    'What needs the member now: pending approvals, applications due a follow-up, unfinished drafts, approved applications, campaign status.',
  parameters: { type: 'OBJECT', properties: { campaignId: S('Optional campaign id') } },
  scopes: ['workspace', 'campaign'],
  input: z.object({ campaignId: uuid.optional() }),
  async run({ campaignId }, ctx) {
    const scope = ctx.campaignId ?? campaignId ?? null;
    if (ctx.campaignId && campaignId && campaignId !== ctx.campaignId) {
      throw new ToolRefusal('outside_context', 'Only this conversation’s campaign.');
    }
    const b = await buildBriefing(ctx.sql, ctx.actor, ctx.workspaceId, scope);
    return { briefing: { ...b, nextSteps: undefined } };
  },
};

const getProfileTool: ReadTool<Record<string, never>> = {
  kind: 'read',
  name: 'get_profile',
  label: 'Reading your profile',
  description:
    'The member’s professional profile: facts they provided or verified (skills, experience, education, preferences) and how many AI suggestions await their review.',
  parameters: { type: 'OBJECT', properties: {} },
  scopes: ['workspace', 'campaign'],
  input: z.object({}).passthrough() as unknown as z.ZodType<Record<string, never>>,
  async run(_args, ctx) {
    const p = await getProfile(ctx.sql, ctx.actor, ctx.workspaceId);
    return {
      facts: p.facts
        .filter((f) => !f.rejected)
        .slice(0, 80)
        .map((f) => ({
          id: f.id,
          category: f.category,
          label: clip(f.label, 300),
          verified: f.verificationStatus === 'user_verified',
        })),
      unverifiedSuggestionsAwaitingReview: p.pending.length,
    };
  },
};

const listCvsTool: ReadTool<Record<string, never>> = {
  kind: 'read',
  name: 'list_cvs',
  label: 'Looking at your CV library',
  description: 'The member’s CV library: titles, target roles and current versions.',
  parameters: { type: 'OBJECT', properties: {} },
  scopes: ['workspace', 'campaign'],
  input: z.object({}).passthrough() as unknown as z.ZodType<Record<string, never>>,
  async run(_args, ctx) {
    const cvs = await listCvs(ctx.sql, ctx.actor, ctx.workspaceId);
    return {
      cvs: cvs.map((cv) => ({
        id: cv.id,
        title: cv.title,
        targetRoles: cv.targetRoles,
        currentVersion: cv.currentVersion
          ? {
              id: cv.currentVersion.id,
              number: cv.currentVersion.versionNumber,
              file: cv.currentVersion.originalFilename,
              uploaded: cv.currentVersion.uploadStatus === 'uploaded',
            }
          : null,
      })),
    };
  },
};

const listCampaignsTool: ReadTool<Record<string, never>> = {
  kind: 'read',
  name: 'list_campaigns',
  label: 'Looking at your campaigns',
  description: 'The workspace’s current campaigns with status, automation mode and progress.',
  parameters: { type: 'OBJECT', properties: {} },
  scopes: ['workspace'],
  input: z.object({}).passthrough() as unknown as z.ZodType<Record<string, never>>,
  async run(_args, ctx) {
    const campaigns = await listCampaigns(ctx.sql, ctx.actor, ctx.workspaceId, 'current');
    return {
      campaigns: campaigns.map((c) => ({
        id: c.id,
        name: c.name,
        targetRole: c.targetRole,
        targetLocation: c.targetLocation,
        status: c.status,
        automationMode: c.automation.mode,
        opportunities: c.progress.opportunitiesDiscovered,
        applications: c.progress.applicationsPrepared,
      })),
    };
  },
};

const getCampaignTool: ReadTool<{ campaignId?: string }> = {
  kind: 'read',
  name: 'get_campaign',
  label: 'Reading the campaign',
  description:
    'One campaign in full: target, preferences, skills, CVs, automation mode, its own context and facts.',
  parameters: {
    type: 'OBJECT',
    properties: { campaignId: S('Campaign id (defaults to this conversation’s campaign)') },
  },
  scopes: ['workspace', 'campaign'],
  input: z.object({ campaignId: uuid.optional() }),
  async run({ campaignId }, ctx) {
    const id = scopedCampaign(ctx, campaignId);
    const b = await getCampaignContext(ctx.sql, ctx.actor, ctx.workspaceId, id);
    const c = b.campaign;
    return {
      campaign: {
        id: c.id,
        name: c.name,
        status: c.status,
        targetRole: c.targetRole,
        targetIndustry: c.targetIndustry,
        targetLocation: c.targetLocation,
        workArrangements: c.workArrangements,
        employmentTypes: c.employmentTypes,
        experienceLevel: c.experienceLevel,
        salary: c.salary,
        targetCompanies: c.targetCompanies,
        excludedCompanies: c.excludedCompanies,
        requiredSkills: c.requiredSkills,
        preferredSkills: c.preferredSkills,
        instructions: clip(c.instructions, 1500),
        automationMode: c.automation.mode,
        cvs: c.cvs.map((cv) => ({ id: cv.cvId, title: cv.title, primary: cv.isPrimary })),
      },
      context: b.context.slice(0, 30).map((x) => ({
        id: x.id,
        kind: x.kind,
        body: clip(x.body, 400),
        status: x.verificationStatus,
      })),
      campaignFacts: b.campaignFacts.slice(0, 40).map((f) => ({ id: f.id, label: f.label })),
    };
  },
};

const listOpportunitiesTool: ReadTool<{ campaignId?: string; limit?: number }> = {
  kind: 'read',
  name: 'list_opportunities',
  label: 'Looking at opportunities',
  description:
    'Opportunities discovery found for a campaign (real listings with their source), best matches first.',
  parameters: {
    type: 'OBJECT',
    properties: {
      campaignId: S('Campaign id (defaults to this conversation’s campaign)'),
      limit: { type: 'INTEGER', description: 'At most this many (default 15, max 30)' },
    },
  },
  scopes: ['workspace', 'campaign'],
  input: z.object({
    campaignId: uuid.optional(),
    limit: z.number().int().min(1).max(30).optional(),
  }),
  async run({ campaignId, limit }, ctx) {
    const id = scopedCampaign(ctx, campaignId);
    const { opportunities, latestRun } = await listCampaignOpportunities(
      ctx.sql,
      ctx.actor,
      ctx.workspaceId,
      id,
      { limit: limit ?? 15 },
    );
    return {
      latestDiscovery: latestRun
        ? { status: latestRun.status, at: latestRun.createdAt ?? null }
        : null,
      opportunities: opportunities.map((o) => ({
        id: o.id,
        title: o.title,
        company: o.company,
        location: o.location,
        workArrangement: o.workArrangement,
        status: o.status,
        kind: o.targetKind,
        hasContactEmail: Boolean(o.contactEmail),
        matchScore: o.match?.score ?? null,
        deadline: o.deadline,
        source: o.sourceHost,
        verification: o.verification,
      })),
    };
  },
};

const listApplicationsTool: ReadTool<{
  campaignId?: string;
  filter?: 'active' | 'closed' | 'all';
}> = {
  kind: 'read',
  name: 'list_applications',
  label: 'Looking at your applications',
  description:
    'Applications with their stage, drafts, CV used and pending approvals. Defaults to active ones.',
  parameters: {
    type: 'OBJECT',
    properties: {
      campaignId: S('Optional campaign id'),
      filter: ENUM(['active', 'closed', 'all'], 'Which applications'),
    },
  },
  scopes: ['workspace', 'campaign'],
  input: z.object({
    campaignId: uuid.optional(),
    filter: z.enum(['active', 'closed', 'all']).optional(),
  }),
  async run({ campaignId, filter }, ctx) {
    const id = ctx.campaignId ? scopedCampaign(ctx, campaignId) : (campaignId ?? null);
    const apps = await listApplications(ctx.sql, ctx.actor, ctx.workspaceId, {
      filter: filter ?? 'active',
      campaignId: id,
      limit: 50,
    });
    return {
      applications: apps.map((a) => ({
        id: a.id,
        campaign: a.campaignName,
        title: a.opportunity.title,
        company: a.opportunity.company,
        stage: a.stage,
        stageLabel: STAGE_COPY[a.stage].label,
        appliedAt: a.appliedAt,
        cv: a.cvLabel,
        drafts: a.documents.map((d) => `${d.kind} v${d.version}`),
        pendingApprovals: a.pendingApprovals,
      })),
    };
  },
};

const getApplicationTool: ReadTool<{ applicationId: string }> = {
  kind: 'read',
  name: 'get_application',
  label: 'Reading the application',
  description:
    'One application in full: the opening, stage, notes, the latest drafts (text), approvals, scheduled follow-ups and recent events.',
  parameters: {
    type: 'OBJECT',
    properties: { applicationId: S('Application id') },
    required: ['applicationId'],
  },
  scopes: ['workspace', 'campaign'],
  input: z.object({ applicationId: uuid }),
  async run({ applicationId }, ctx) {
    const d = await scopedApplication(ctx, applicationId);
    return {
      application: {
        id: d.application.id,
        stage: d.application.stage,
        appliedAt: d.application.appliedAt,
        cv: d.application.cvLabel,
        notes: clip(d.application.notes, 1000),
      },
      opening: {
        id: d.opportunity.id,
        title: d.opportunity.title,
        company: d.opportunity.company,
        location: d.opportunity.location,
        applicationUrl: d.opportunity.applicationUrl,
        requiredSkills: d.opportunity.requiredSkills,
        description: clip(d.opportunity.description, 1200),
      },
      campaign: {
        id: d.campaign.id,
        name: d.campaign.name,
        automation: d.campaign.automation.mode,
      },
      drafts: d.documents.map((doc) => ({
        id: doc.id,
        kind: doc.kind,
        version: doc.version,
        grounding: doc.groundingStatus,
        removedStatements: doc.grounding.removed.length,
        text: clip(doc.body, 1500),
      })),
      approvals: d.approvals.slice(0, 10).map((p) => ({
        id: p.id,
        action: p.actionType,
        status: p.status,
        destination: p.destination,
        authorization: p.authorizationKind,
        execution: p.executionStatus,
      })),
      followUps: d.followUps.slice(0, 10).map((f) => ({
        id: f.id,
        recipient: f.recipient,
        scheduledFor: f.scheduledFor,
        status: f.status,
        canCancel: f.canCancel,
      })),
      recentEvents: d.events.slice(0, 6).map((e) => ({ kind: e.kind, at: e.createdAt })),
    };
  },
};

const listApprovalsTool: ReadTool<{ filter?: 'pending' | 'all' }> = {
  kind: 'read',
  name: 'list_approvals',
  label: 'Checking approvals',
  description: 'Approval requests for external actions (submissions, emails, follow-ups).',
  parameters: {
    type: 'OBJECT',
    properties: { filter: ENUM(['pending', 'all'], 'Default pending') },
  },
  scopes: ['workspace', 'campaign'],
  input: z.object({ filter: z.enum(['pending', 'all']).optional() }),
  async run({ filter }, ctx) {
    const approvals = await listApprovals(ctx.sql, ctx.actor, ctx.workspaceId, {
      filter: filter ?? 'pending',
      limit: 30,
    });
    return {
      approvals: approvals
        .filter((p) => !ctx.campaignId || p.campaignId === ctx.campaignId)
        .map((p) => ({
          id: p.id,
          applicationId: p.applicationId,
          action: p.actionType,
          status: p.status,
          opening: p.opportunityTitle,
          company: p.company,
          destination: p.destination,
          canDecide: p.canDecide,
          execution: p.executionStatus,
        })),
    };
  },
};

const getOutreachStatusTool: ReadTool<Record<string, never>> = {
  kind: 'read',
  name: 'get_outreach_status',
  label: 'Checking today’s emails',
  description:
    'Emails ZUILT sent or is sending for the member in the last 24 hours (this chat’s search when it has one), by kind (roles, gigs, local businesses), plus the daily cap and whether Gmail is connected. Report it like "Sent 8 emails today: 5 roles and 3 local businesses."',
  parameters: { type: 'OBJECT', properties: {} },
  scopes: ['workspace', 'campaign'],
  input: z.object({}).passthrough() as unknown as z.ZodType<Record<string, never>>,
  async run(_args, ctx) {
    const status = await getOutreachStatus(ctx.sql, ctx.actor, ctx.workspaceId, ctx.campaignId);
    return { ...status, summary: sentTodayLine(status) };
  },
};

const listMemoriesTool: ReadTool<Record<string, never>> = {
  kind: 'read',
  name: 'list_memories',
  label: 'Checking what you asked me to remember',
  description: 'Everything the member asked ZUILT to remember, with ids (for forgetting).',
  parameters: { type: 'OBJECT', properties: {} },
  scopes: ['workspace', 'campaign'],
  input: z.object({}).passthrough() as unknown as z.ZodType<Record<string, never>>,
  async run(_args, ctx) {
    const memories = await listMemories(ctx.sql, ctx.actor, ctx.workspaceId);
    return { memories: memories.map((m) => ({ id: m.id, kind: m.kind, text: m.body })) };
  },
};

// ---------------------------------------------------------------------------
// Action tools (confirm first unless the campaign is on Autopilot)
// ---------------------------------------------------------------------------

const campaignFields = {
  targetIndustry: S('Industry'),
  targetLocation: S('City, country or "Remote"'),
  workArrangements: ARR('remote / hybrid / onsite', ENUM(WORK_ARRANGEMENTS, 'arrangement')),
  employmentTypes: ARR('Employment types', ENUM(EMPLOYMENT_TYPES, 'type')),
  experienceLevel: ENUM(CAMPAIGN_EXPERIENCE_LEVELS, 'Experience level'),
  targetCompanies: ARR('Companies to aim for'),
  excludedCompanies: ARR('Companies to avoid'),
  requiredSkills: ARR('Skills the roles must use'),
  preferredSkills: ARR('Nice-to-have skills'),
  instructions: S('Free-text instructions for this campaign'),
};
const CAMPAIGN_KEYS = [
  'name',
  'targetRole',
  ...Object.keys(campaignFields),
] as const satisfies readonly string[];

/** Keep only fields the tool allows (the model may send extras such as automation). */
function pick(args: Record<string, unknown>, keys: readonly string[]) {
  return Object.fromEntries(Object.entries(args).filter(([k]) => keys.includes(k)));
}

const fieldLines = (fields: Record<string, unknown>) =>
  Object.entries(fields)
    .filter(([k, v]) => k !== 'campaignId' && v !== undefined && v !== null)
    .map(([k, v]) => {
      const label = k.replace(/([A-Z])/g, ' $1').toLowerCase();
      return `${label}: ${Array.isArray(v) ? v.join(', ') || '—' : clip(String(v), 200)}`;
    });

type CampaignArgs = z.output<typeof createCampaignInput>;

/** What happened to the search run, in one line for the chat (pure). */
export function runLine(run: RunStart | null): string {
  if (!run) {
    return 'Before I search: where do you want to work (a city or country, or remote)?';
  }
  switch (run.status) {
    case 'started':
      return 'I’m searching now and will report back here.';
    case 'already_running':
      return 'A search is already running; I’ll report back here.';
    case 'not_active':
      return 'It’s paused, so nothing is searched until you resume it.';
    case 'rate_limited':
      return 'You’ve hit today’s search limit; I’ll search again tomorrow.';
  }
}

async function runIfLocated(
  ctx: AssistantToolContext,
  campaign: CampaignView,
  cvCity: string | null,
) {
  const where = resolveSearchLocation(campaign, cvCity);
  if (where.kind === 'unknown') return { where, run: null };
  return { where, run: await startCampaignRun(ctx.sql, ctx.actor, ctx.workspaceId, campaign.id) };
}

const NAME_MAX = 120;
const nthName = (name: string, n: number) => {
  if (n === 1) return name;
  const suffix = ` (${n})`;
  return `${name.slice(0, NAME_MAX - suffix.length).trimEnd()}${suffix}`;
};

const createCampaignTool: ActionTool<CampaignArgs> = {
  kind: 'action',
  chatCampaign: true,
  name: 'create_campaign',
  label: 'Set up this chat’s search',
  description:
    'Set up THIS chat’s search (its campaign) from what the member wants, e.g. "find me remote React jobs". Use it as soon as they say what they want; it runs at once (no confirm card), is linked to this chat and starts searching. Include only fields they gave; location: what they said wins (leave it out to use their CV’s city). One per chat: later tweaks use update_campaign; a different search belongs in a new chat. Automation cannot be set here.',
  parameters: {
    type: 'OBJECT',
    properties: {
      name: S('Short name for the search, e.g. "Remote React roles"'),
      targetRole: S('Target role'),
      ...campaignFields,
    },
    required: ['name', 'targetRole'],
  },
  scopes: ['workspace'],
  input: z
    .record(z.string(), z.unknown())
    .transform((v) => pick(v, CAMPAIGN_KEYS))
    .pipe(createCampaignInput) as unknown as z.ZodType<CampaignArgs>,
  async plan(args) {
    if (args.automation) throw new ToolRefusal('automation', 'Automation is set by a person.');
    return {
      summary: `Set up this chat’s search: ${args.targetRole}${args.targetLocation ? ` in ${args.targetLocation}` : ''}`,
      campaignId: null,
      applicationId: null,
    };
  },
  describe: (args) => fieldLines({ ...args, name: undefined, targetRole: args.targetRole }),
  async execute(args, ctx) {
    const cvCity = await memberCvLocation(ctx.sql, ctx.actor, ctx.workspaceId);
    const fields = { ...args, automation: undefined };
    const wantsRemoteOnly = remoteOnly({
      workArrangements: fields.workArrangements ?? [],
      targetLocation: fields.targetLocation ?? null,
    });
    if (!fields.targetLocation && cvCity && !wantsRemoteOnly) fields.targetLocation = cvCity;
    let campaign: CampaignView | null = null;
    for (let n = 1; n <= 5 && !campaign; n++) {
      try {
        campaign = await createCampaign(ctx.sql, ctx.actor, ctx.workspaceId, {
          ...fields,
          name: nthName(args.name, n),
        });
      } catch (error) {
        if (toolFailureReason(error) !== 'campaign_name_taken' || n === 5) throw error;
      }
    }
    const c = campaign!;
    await agentCall(
      ctx.sql,
      ctx.actor,
      (tx) => tx`select private.link_agent_conversation_campaign(${ctx.conversationId}, ${c.id})`,
    );
    // From here on this chat is about this campaign.
    ctx.campaignId = c.id;
    // Use the member's newest ready CV for drafts.
    try {
      const cvs = await listCvs(ctx.sql, ctx.actor, ctx.workspaceId);
      const ready = cvs.find((cv) => cv.currentVersion?.uploadStatus === 'uploaded');
      if (ready) {
        await setCampaignCvs(ctx.sql, ctx.actor, ctx.workspaceId, c.id, {
          cvIds: [ready.id],
          primaryCvId: ready.id,
        });
      }
    } catch {
      // A CV that is not ready yet is attached later; the search does not need it.
    }
    const fresh = await getCampaign(ctx.sql, ctx.actor, ctx.workspaceId, c.id);
    const { where, run } = await runIfLocated(ctx, fresh, cvCity);
    const place =
      where.kind === 'remote'
        ? ' (remote)'
        : where.location
          ? ` in ${where.location}${where.kind === 'cv' ? ' (from your CV)' : ''}`
          : '';
    return {
      message: `Set up the search “${c.name}”: ${c.targetRole}${place}. ${runLine(run)}`,
      result: {
        campaignId: c.id,
        location: where.location,
        locationFrom: where.kind,
        run: run?.status ?? 'location_needed',
      },
    };
  },
};

type UpdateCampaignArgs = z.output<typeof updateCampaignInput> & { campaignId: string };

const updateCampaignTool: ActionTool<UpdateCampaignArgs> = {
  kind: 'action',
  chatCampaign: true,
  name: 'update_campaign',
  label: 'Update the search',
  description:
    'Change this chat’s search (its campaign): target, location, skills, companies, instructions — whenever the member tweaks what they want. Only the fields to change. Runs at once on this chat’s own campaign; a changed target or location starts a fresh search. Never automation or status.',
  parameters: {
    type: 'OBJECT',
    properties: {
      campaignId: S('Campaign id (defaults to this conversation’s campaign)'),
      name: S('New name'),
      targetRole: S('New target role'),
      ...campaignFields,
    },
  },
  scopes: ['workspace', 'campaign'],
  input: z
    .record(z.string(), z.unknown())
    .transform((v) => ({
      ...(v.campaignId === undefined ? {} : { campaignId: v.campaignId }),
      fields: pick(v, CAMPAIGN_KEYS),
    }))
    .pipe(
      z.object({ campaignId: uuid.optional(), fields: updateCampaignInput }).transform((v) => ({
        ...v.fields,
        campaignId: v.campaignId as string,
      })),
    ) as unknown as z.ZodType<UpdateCampaignArgs>,
  async plan(args, ctx) {
    const id = scopedCampaign(ctx, args.campaignId);
    args.campaignId = id;
    const b = await getCampaignContext(ctx.sql, ctx.actor, ctx.workspaceId, id);
    return {
      summary: `Update the search “${b.campaign.name}”`,
      campaignId: id,
      applicationId: null,
    };
  },
  describe: (args) => fieldLines(args),
  async execute(args, ctx) {
    const { campaignId, ...fields } = args;
    const c = await updateCampaign(ctx.sql, ctx.actor, ctx.workspaceId, campaignId, fields);
    const retarget = [
      'targetRole',
      'targetLocation',
      'workArrangements',
      'employmentTypes',
      'targetIndustry',
    ].some((k) => (fields as Record<string, unknown>)[k] !== undefined);
    let tail = '';
    if (retarget && c.status === 'active' && ctx.campaignId === c.id) {
      const cvCity = await memberCvLocation(ctx.sql, ctx.actor, ctx.workspaceId);
      const { run } = await runIfLocated(ctx, c, cvCity);
      tail = ` ${runLine(run)}`;
    }
    return {
      message: `Updated the search “${c.name}”.${tail}`,
      result: { campaignId: c.id },
    };
  },
};

const runCampaignTool: ActionTool<Record<string, never>> = {
  kind: 'action',
  chatCampaign: true,
  name: 'run_campaign',
  label: 'Search now',
  description:
    'Search again now for this chat’s campaign (new openings). Runs at once; results are reported in this chat when the search finishes. If the result says location_needed, ask once where they want to work.',
  parameters: { type: 'OBJECT', properties: {} },
  scopes: ['campaign'],
  input: z.object({}).passthrough() as unknown as z.ZodType<Record<string, never>>,
  async plan(_args, ctx) {
    const id = scopedCampaign(ctx, null);
    return { summary: 'Search now for this chat’s campaign', campaignId: id, applicationId: null };
  },
  describe: () => ['searches now; results are reported in this chat'],
  async execute(_args, ctx) {
    const id = scopedCampaign(ctx, null);
    const c = await getCampaign(ctx.sql, ctx.actor, ctx.workspaceId, id);
    const cvCity = await memberCvLocation(ctx.sql, ctx.actor, ctx.workspaceId);
    const { run } = await runIfLocated(ctx, c, cvCity);
    return {
      message: runLine(run),
      result: { campaignId: id, run: run?.status ?? 'location_needed' },
    };
  },
};

const setCampaignStatusTool: ActionTool<{ change: 'pause' | 'resume' }> = {
  kind: 'action',
  chatCampaign: true,
  name: 'set_campaign_status',
  label: 'Pause or resume',
  description:
    'Pause this chat’s campaign (no searching or emailing until resumed) or resume it, when the member asks.',
  parameters: {
    type: 'OBJECT',
    properties: { change: ENUM(['pause', 'resume'], 'pause or resume') },
    required: ['change'],
  },
  scopes: ['campaign'],
  input: z.object({ change: z.enum(['pause', 'resume']) }),
  async plan(args, ctx) {
    const id = scopedCampaign(ctx, null);
    return {
      summary:
        args.change === 'pause' ? 'Pause this chat’s campaign' : 'Resume this chat’s campaign',
      campaignId: id,
      applicationId: null,
    };
  },
  describe: (args) => [args.change === 'pause' ? 'nothing runs until you resume' : 'it runs again'],
  async execute(args, ctx) {
    const id = scopedCampaign(ctx, null);
    const before = await getCampaign(ctx.sql, ctx.actor, ctx.workspaceId, id);
    const want = args.change === 'pause' ? 'paused' : 'active';
    const c =
      before.status === want
        ? before
        : await setCampaignStatus(ctx.sql, ctx.actor, ctx.workspaceId, id, args.change);
    return {
      message: c.status === 'paused' ? `Paused “${c.name}”.` : `Resumed “${c.name}”.`,
      result: { campaignId: id, status: c.status },
    };
  },
};

type StartArgs = { opportunityId: string; cvId?: string | null };

const startApplicationTool: ActionTool<StartArgs> = {
  kind: 'action',
  name: 'start_application',
  label: 'Start an application',
  description:
    'Start an application draft for one opportunity (from list_opportunities). Optionally choose the CV.',
  parameters: {
    type: 'OBJECT',
    properties: {
      opportunityId: S('Opportunity id'),
      cvId: S('Optional CV id; defaults to the campaign’s primary CV'),
    },
    required: ['opportunityId'],
  },
  scopes: ['workspace', 'campaign'],
  input: z.object({ opportunityId: uuid, cvId: uuid.nullish() }),
  async plan(args, ctx) {
    const [opp] = await agentCall(
      ctx.sql,
      ctx.actor,
      (tx) => tx<{ campaign_id: string; title: string; company: string | null }[]>`
        select campaign_id, title, company from public.opportunities
        where id = ${args.opportunityId} and workspace_id = ${ctx.workspaceId}`,
    );
    if (!opp) throw new ToolRefusal('not_found', 'That opportunity does not exist.');
    scopedCampaign(ctx, opp.campaign_id);
    return {
      summary: `Start an application for ${opp.title}${opp.company ? ` at ${opp.company}` : ''}`,
      campaignId: opp.campaign_id,
      applicationId: null,
    };
  },
  describe: (args) => (args.cvId ? ['with the CV you chose'] : ['with the campaign’s primary CV']),
  async execute(args, ctx) {
    const [opp] = await agentCall(
      ctx.sql,
      ctx.actor,
      (tx) => tx<{ campaign_id: string }[]>`
        select campaign_id from public.opportunities
        where id = ${args.opportunityId} and workspace_id = ${ctx.workspaceId}`,
    );
    if (!opp) throw new ToolRefusal('not_found', 'That opportunity no longer exists.');
    const a = await createApplication(ctx.sql, ctx.actor, ctx.workspaceId, opp.campaign_id, {
      opportunityId: args.opportunityId,
      cvId: args.cvId ?? null,
    });
    return {
      message: `Started the application for ${a.opportunity.title}.`,
      result: { applicationId: a.id },
      link: `/app/applications/${a.id}`,
    };
  },
};

type DraftArgs = z.output<typeof generateDocumentInput> & { applicationId: string };

const draftDocumentTool: ActionTool<DraftArgs> = {
  kind: 'action',
  name: 'draft_document',
  label: 'Write a draft',
  description:
    'Write a grounded draft for an application: cv_tailoring (how to tailor the CV), cover_letter, answers (to application questions), outreach_message or follow_up_message. Every claim is checked against the member’s own information; unsupported statements are removed.',
  parameters: {
    type: 'OBJECT',
    properties: {
      applicationId: S('Application id'),
      kind: ENUM(DOCUMENT_KINDS, 'What to write'),
      instructions: S('Optional guidance from the member (tone, focus)'),
      questions: ARR('For answers: the questions to answer'),
      channel: ENUM(MESSAGE_CHANNELS, 'For messages: email, linkedin or other'),
      recipientName: S('For messages: recipient name if the member gave it'),
    },
    required: ['applicationId', 'kind'],
  },
  scopes: ['workspace', 'campaign'],
  input: z
    .record(z.string(), z.unknown())
    .transform((v) => ({
      applicationId: v.applicationId,
      doc: pick(v, ['kind', 'instructions', 'questions', 'channel', 'recipientName']),
    }))
    .pipe(
      z.object({ applicationId: uuid, doc: generateDocumentInput }).transform((v) => ({
        ...v.doc,
        applicationId: v.applicationId,
      })),
    ) as unknown as z.ZodType<DraftArgs>,
  async plan(args, ctx) {
    const d = await scopedApplication(ctx, args.applicationId);
    return {
      summary: `Write a ${DOCUMENT_KIND_COPY[args.kind].label.toLowerCase()} for ${appName(d)}`,
      campaignId: d.application.campaignId,
      applicationId: d.application.id,
    };
  },
  describe: (args) => [
    ...(args.instructions ? [`guidance: ${clip(args.instructions, 200)}`] : []),
    ...(args.questions?.length ? [`${args.questions.length} question(s) to answer`] : []),
    'grounded in your own information; nothing is sent',
  ],
  async execute(args, ctx) {
    const { applicationId, ...input } = args;
    const doc = await generateApplicationDocument(
      ctx.sql,
      ctx.actor,
      ctx.ai,
      ctx.workspaceId,
      applicationId,
      input,
    );
    const removed = doc.grounding.removed.length;
    return {
      message: `Wrote ${DOCUMENT_KIND_COPY[doc.kind].label.toLowerCase()} v${doc.version}${
        removed
          ? ` — ${removed} statement${removed === 1 ? '' : 's'} removed because your information does not support ${removed === 1 ? 'it' : 'them'}`
          : ''
      }.`,
      result: {
        documentId: doc.id,
        kind: doc.kind,
        version: doc.version,
        groundingStatus: doc.groundingStatus,
        removedStatements: removed,
      },
      link: `/app/applications/${applicationId}`,
    };
  },
};

type ApprovalArgs = {
  applicationId: string;
  actionType: ExternalActionType;
  destination?: string | null;
};

function approvalMessage(p: { status: string; authorizationKind: string | null }) {
  return p.status === 'approved'
    ? 'Authorised by the campaign’s Autopilot and recorded. ZUILT sends it from the member’s connected Gmail (it waits until Gmail is connected).'
    : 'Approval requested — approve or reject it on the application. Nothing is sent until it is approved.';
}

const requestSendApprovalTool: ActionTool<ApprovalArgs> = {
  kind: 'action',
  name: 'request_send_approval',
  label: 'Ask for approval to send',
  description:
    'Ask for approval to take an external action for an application: submit_application, send_email or send_message (follow-ups: use propose_follow_up). The drafts it covers must exist. Never sends anything itself.',
  parameters: {
    type: 'OBJECT',
    properties: {
      applicationId: S('Application id'),
      actionType: ENUM(EXTERNAL_ACTION_TYPES, 'The external action'),
      destination: S(
        'Email address or link the member typed (not needed for submit_application: the listing link is used)',
      ),
    },
    required: ['applicationId', 'actionType'],
  },
  scopes: ['workspace', 'campaign'],
  input: z.object({
    applicationId: uuid,
    actionType: z.enum(EXTERNAL_ACTION_TYPES),
    destination: line(2048).nullish(),
  }),
  async plan(args, ctx) {
    if (args.actionType === 'send_followup') {
      throw new ToolRefusal(
        'use_propose_follow_up',
        'Follow-ups are scheduled with propose_follow_up, which writes the message and schedules it.',
      );
    }
    const d = await scopedApplication(ctx, args.applicationId);
    if (args.actionType !== 'submit_application') {
      if (!args.destination) {
        throw new ToolRefusal('missing_destination', 'Ask the member where to send it.');
      }
      requireUserDestination(ctx, args.destination);
    }
    return {
      summary: `${ACTION_COPY[args.actionType].label} for ${appName(d)} — request approval`,
      campaignId: d.application.campaignId,
      applicationId: d.application.id,
    };
  },
  describe: (args) => [
    ...(args.destination ? [`to: ${args.destination}`] : ['to: the listing’s application link']),
    'records an approval request; nothing is sent now',
  ],
  async execute(args, ctx) {
    const p = await requestApproval(ctx.sql, ctx.actor, ctx.workspaceId, args.applicationId, {
      actionType: args.actionType,
      destination: args.destination ?? null,
    });
    return {
      message: approvalMessage(p),
      result: { approvalId: p.id, status: p.status, decisionReason: p.decisionReason },
      link: `/app/applications/${args.applicationId}`,
    };
  },
};

type FollowUpArgs = {
  applicationId: string;
  destination: string;
  scheduledFor?: string | null;
  recipientName?: string | null;
  instructions?: string | null;
  note?: string | null;
};

const followUpWhen = (iso: string | null | undefined) => iso ?? new Date().toISOString();

const proposeFollowUpTool: ActionTool<FollowUpArgs> = {
  kind: 'action',
  name: 'propose_follow_up',
  label: 'Schedule a follow-up',
  description:
    'Schedule a follow-up email for an application (M10): write a grounded follow-up message, then schedule it for a date to the email address the member gave. It is an approval request: it is sent from the member’s Gmail only once approved (or authorised by the campaign’s Autopilot) and on or after the date.',
  parameters: {
    type: 'OBJECT',
    properties: {
      applicationId: S('Application id'),
      destination: S('Recipient email address, exactly as the member typed it'),
      scheduledFor: S(
        'When to send, ISO 8601 with offset (e.g. 2027-01-05T09:00:00+01:00); omit to send as soon as approved',
      ),
      recipientName: S('Recipient name if the member gave it'),
      instructions: S('Optional guidance for the message (tone, what to mention)'),
      note: S('Optional private note shown with the follow-up'),
    },
    required: ['applicationId', 'destination'],
  },
  scopes: ['workspace', 'campaign'],
  input: z.object({
    applicationId: uuid,
    destination: line(320),
    scheduledFor: z.iso.datetime({ offset: true }).nullish(),
    recipientName: line(120).nullish(),
    instructions: z.string().trim().min(1).max(1000).nullish(),
    note: z.string().trim().min(1).max(1000).nullish(),
  }),
  async plan(args, ctx) {
    const d = await scopedApplication(ctx, args.applicationId);
    requireUserDestination(ctx, args.destination);
    // Same rules as the Follow-ups form (email address, date window), checked before proposing.
    const checked = scheduleFollowUpInput.safeParse({
      recipient: args.destination,
      scheduledFor: followUpWhen(args.scheduledFor),
      note: args.note ?? null,
    });
    if (!checked.success) {
      throw new ToolRefusal(
        'invalid_follow_up',
        'A follow-up needs the recipient’s email address and a valid date; ask the member.',
      );
    }
    return {
      summary: `Schedule a follow-up for ${appName(d)} and request approval to send it`,
      campaignId: d.application.campaignId,
      applicationId: d.application.id,
    };
  },
  describe: (args) => [
    `to: ${args.destination}`,
    args.scheduledFor ? `when: ${args.scheduledFor}` : 'when: as soon as it is approved',
    ...(args.instructions ? [`guidance: ${clip(args.instructions, 200)}`] : []),
    'writes the message and schedules it; nothing is sent until it is approved',
  ],
  async execute(args, ctx) {
    const doc = await generateApplicationDocument(
      ctx.sql,
      ctx.actor,
      ctx.ai,
      ctx.workspaceId,
      args.applicationId,
      {
        kind: 'follow_up_message',
        channel: 'email',
        recipientName: args.recipientName ?? null,
        instructions: args.instructions ?? null,
      },
    );
    const input = scheduleFollowUpInput.parse({
      recipient: args.destination,
      scheduledFor: followUpWhen(args.scheduledFor),
      note: args.note ?? null,
    });
    const f = await scheduleFollowUp(
      ctx.sql,
      ctx.actor,
      ctx.workspaceId,
      args.applicationId,
      input,
    );
    const status =
      f.status === 'awaiting_approval'
        ? 'Approval requested — approve or reject it on the application. Nothing is sent until it is approved.'
        : 'Authorised by the campaign’s Autopilot and recorded. It is sent from the member’s connected Gmail on or after that time (it waits until Gmail is connected).';
    return {
      message: `Wrote follow-up v${doc.version} and scheduled it for ${f.scheduledFor}. ${status}`,
      result: { documentId: doc.id, followUpId: f.id, approvalId: f.approvalId, status: f.status },
      link: `/app/applications/${args.applicationId}`,
    };
  },
};

const cancelFollowUpTool: ActionTool<{ applicationId: string; followUpId: string }> = {
  kind: 'action',
  name: 'cancel_follow_up',
  label: 'Cancel a follow-up',
  description:
    'Cancel a scheduled follow-up that has not been sent yet (ids from get_application → followUps).',
  parameters: {
    type: 'OBJECT',
    properties: {
      applicationId: S('Application id'),
      followUpId: S('Follow-up id'),
    },
    required: ['applicationId', 'followUpId'],
  },
  scopes: ['workspace', 'campaign'],
  input: z.object({ applicationId: uuid, followUpId: uuid }),
  async plan(args, ctx) {
    const d = await scopedApplication(ctx, args.applicationId);
    const f = d.followUps.find((x) => x.id === args.followUpId);
    if (!f) throw new ToolRefusal('follow_up_not_found', 'No such follow-up on this application.');
    if (!f.canCancel) {
      throw new ToolRefusal('follow_up_closed', 'This follow-up can no longer be cancelled.');
    }
    return {
      summary: `Cancel the follow-up to ${f.recipient} for ${appName(d)}`,
      campaignId: d.application.campaignId,
      applicationId: d.application.id,
    };
  },
  describe: () => ['the follow-up and its approval are cancelled; nothing is sent'],
  async execute(args, ctx) {
    const f = await cancelFollowUp(ctx.sql, ctx.actor, ctx.workspaceId, args.followUpId);
    return {
      message: `Follow-up cancelled (status: ${f.status}).`,
      result: { followUpId: f.id, status: f.status },
      link: `/app/applications/${args.applicationId}`,
    };
  },
};

type UpdateApplicationArgs = {
  applicationId: string;
  stage?: (typeof TRACKING_STAGES)[number];
  note?: string | null;
  notes?: string | null;
};

const updateApplicationTool: ActionTool<UpdateApplicationArgs> = {
  kind: 'action',
  name: 'update_application',
  label: 'Update the application',
  description:
    'Update an application the member told you about: move its stage (applied, interviewing, offer, hired, not_selected, withdrawn) with an optional note, and/or replace its notes.',
  parameters: {
    type: 'OBJECT',
    properties: {
      applicationId: S('Application id'),
      stage: ENUM(TRACKING_STAGES, 'New stage'),
      note: S('Short note for the stage change'),
      notes: S('The application’s notes (replaces them)'),
    },
    required: ['applicationId'],
  },
  scopes: ['workspace', 'campaign'],
  input: z
    .object({
      applicationId: uuid,
      stage: z.enum(TRACKING_STAGES).optional(),
      note: z.string().trim().min(1).max(1000).nullish(),
      notes: z.string().trim().max(4000).nullish(),
    })
    .refine((v) => v.stage !== undefined || v.notes !== undefined, 'Nothing to update'),
  async plan(args, ctx) {
    const d = await scopedApplication(ctx, args.applicationId);
    const parts = [
      args.stage ? `mark it ${STAGE_COPY[args.stage].label.toLowerCase()}` : null,
      args.notes !== undefined ? 'update its notes' : null,
    ].filter(Boolean);
    return {
      summary: `${appName(d)}: ${parts.join(' and ')}`,
      campaignId: d.application.campaignId,
      applicationId: d.application.id,
    };
  },
  describe: (args) => [
    ...(args.stage ? [`stage: ${STAGE_COPY[args.stage].label}`] : []),
    ...(args.note ? [`note: ${clip(args.note, 200)}`] : []),
    ...(args.notes !== undefined ? [`notes: ${clip(args.notes || '(cleared)', 200)}`] : []),
  ],
  async execute(args, ctx) {
    if (args.stage) {
      await setApplicationStage(ctx.sql, ctx.actor, ctx.workspaceId, args.applicationId, {
        stage: args.stage,
        note: args.note ?? null,
      });
    }
    if (args.notes !== undefined) {
      await updateApplicationNotes(
        ctx.sql,
        ctx.actor,
        ctx.workspaceId,
        args.applicationId,
        args.notes ?? null,
      );
    }
    return {
      message: `Updated the application${args.stage ? ` — now ${STAGE_COPY[args.stage].label.toLowerCase()}` : ''}.`,
      result: { applicationId: args.applicationId, stage: args.stage ?? null },
      link: `/app/applications/${args.applicationId}`,
    };
  },
};

const forgetMemoryTool: ActionTool<{ memoryId: string }> = {
  kind: 'action',
  name: 'forget_memory',
  label: 'Forget something',
  description: 'Forget one thing the member asked ZUILT to remember (id from MEMORY).',
  parameters: {
    type: 'OBJECT',
    properties: { memoryId: S('Memory id') },
    required: ['memoryId'],
  },
  scopes: ['workspace', 'campaign'],
  input: z.object({ memoryId: uuid }),
  async plan(args, ctx) {
    const memories = await listMemories(ctx.sql, ctx.actor, ctx.workspaceId);
    const m = memories.find((x) => x.id === args.memoryId);
    if (!m) throw new ToolRefusal('not_found', 'No such memory.');
    return { summary: `Forget: “${clip(m.body, 200)}”`, campaignId: null, applicationId: null };
  },
  describe: () => [],
  async execute(args, ctx) {
    await deleteMemory(ctx.sql, ctx.actor, ctx.workspaceId, args.memoryId);
    return { message: 'Forgotten.', result: { memoryId: args.memoryId } };
  },
};

export const ASSISTANT_TOOLS: AssistantTool[] = [
  getBriefingTool,
  getProfileTool,
  listCvsTool,
  listCampaignsTool,
  getCampaignTool,
  listOpportunitiesTool,
  listApplicationsTool,
  getApplicationTool,
  listApprovalsTool,
  getOutreachStatusTool,
  listMemoriesTool,
  createCampaignTool,
  updateCampaignTool,
  runCampaignTool,
  setCampaignStatusTool,
  startApplicationTool,
  draftDocumentTool,
  requestSendApprovalTool,
  proposeFollowUpTool,
  cancelFollowUpTool,
  updateApplicationTool,
  forgetMemoryTool,
] as AssistantTool[];

/** The `remember` tool is handled by the engine itself (saved at once, shown with Forget). */
export const REMEMBER_TOOL: AiToolDeclaration = {
  name: 'remember',
  description:
    'Remember a preference, fact, goal or constraint the member stated about themselves or their search, for future conversations. "evidence" must be an exact quote from the member’s own message. Never remember things you inferred.',
  parameters: {
    type: 'OBJECT',
    properties: {
      statement: S('What to remember, in one short sentence'),
      kind: ENUM(['preference', 'fact', 'goal', 'constraint'], 'Kind'),
      evidence: S('Exact quote from the member’s message'),
    },
    required: ['statement', 'kind', 'evidence'],
  },
};

export function assistantToolsFor(scope: 'workspace' | 'campaign'): AssistantTool[] {
  return ASSISTANT_TOOLS.filter((t) => t.scopes.includes(scope));
}

export function findAssistantTool(name: string): AssistantTool | undefined {
  return ASSISTANT_TOOLS.find((t) => t.name === name);
}

export function assistantDeclarations(scope: 'workspace' | 'campaign'): AiToolDeclaration[] {
  return [
    ...assistantToolsFor(scope).map((t) => ({
      name: t.name,
      description:
        t.kind !== 'action'
          ? t.description
          : t.chatCampaign
            ? `${t.description} (Changes only this chat’s own search: runs at once, recorded.)`
            : `${t.description} (Changes data: the member confirms it first unless the campaign is on Autopilot.)`,
      parameters: t.parameters,
    })),
    REMEMBER_TOOL,
  ];
}

/** Stable reason for a failed tool or action, for the audit log and the model. */
export function toolFailureReason(error: unknown): string {
  if (error instanceof ToolRefusal) return error.reason;
  if (error instanceof AppError) {
    const reason = (error.details as { reason?: unknown } | undefined)?.reason;
    if (typeof reason === 'string' && /^[a-z_]{1,64}$/.test(reason)) return reason;
    return error.code.toLowerCase();
  }
  if (error instanceof z.ZodError) return 'invalid_arguments';
  return 'tool_failed';
}
