import { withUserContext, type Sql, type Tx, type UserActor } from '@zuilt/db';
import {
  identityError,
  listReusablePortfolioProjects,
  parseFactValue,
  toFact,
  type AddFactInput,
  type FactRow,
  type FactView,
  type PortfolioProjectView,
} from '@zuilt/identity';
import { requireMembership, type WorkspaceRole } from '@zuilt/workspaces';
import { campaignError, mapCampaignDbErrors } from './errors';
import {
  campaignPermissions,
  canSetAutomationMode,
  type AutomationMode,
  type CampaignAutomation,
  type ExternalActionType,
  type CampaignExperienceLevel,
  type CampaignPermissions,
  type CampaignStatus,
  type ContextKind,
  type DiscoveryFrequency,
  type EmploymentType,
  type SalaryPeriod,
  type StatusAction,
  type WorkArrangement,
} from './model';
import {
  toCampaignFields,
  type AutomationInput,
  type AddContextInput,
  type CreateCampaignInput,
  type SetCampaignCvsInput,
  type UpdateCampaignInput,
  type UpdateContextInput,
} from './schemas';

/**
 * Campaign services (spec §3.4, §4.5, §6.3): reads under RLS, writes through the
 * private.* functions, all inside withUserContext. Callers' membership is checked
 * first for clean 404/403s; the database re-checks everything and audits writes.
 */

const iso = (v: Date | string | null | undefined): string | null =>
  v === null || v === undefined ? null : new Date(v).toISOString();

const call = <T>(sql: Sql, actor: UserActor, fn: (tx: Tx) => Promise<T>) =>
  mapCampaignDbErrors(withUserContext(sql, actor, fn));

// ---------------------------------------------------------------------------
// Views
// ---------------------------------------------------------------------------

export interface CampaignCvView {
  cvId: string;
  title: string;
  isPrimary: boolean;
  /** The CV's current version: campaigns always use the newest uploaded version. */
  currentVersion: { id: string; versionNumber: number; originalFilename: string } | null;
}

export interface CampaignView {
  id: string;
  name: string;
  targetRole: string;
  targetIndustry: string | null;
  targetLocation: string | null;
  workArrangements: WorkArrangement[];
  employmentTypes: EmploymentType[];
  experienceLevel: CampaignExperienceLevel | null;
  salary: { min: number | null; max: number | null; currency: string; period: SalaryPeriod } | null;
  targetCompanies: string[];
  excludedCompanies: string[];
  excludedIndustries: string[];
  requiredSkills: string[];
  preferredSkills: string[];
  instructions: string | null;
  status: CampaignStatus;
  statusChangedAt: string;
  archivedAt: string | null;
  executionSettings: {
    discoveryFrequency: DiscoveryFrequency;
  };
  /** Automation permission (spec §11); enforced from M9/M10 via campaignRequiresApproval. */
  automation: CampaignAutomation;
  /**
   * Phase 5: the workspace's manual-approval switch. When on, every external action asks first,
   * whatever `automation` says (campaignRequiresApproval and private.approval_decision agree).
   */
  manualApproval: boolean;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
  cvs: CampaignCvView[];
  primaryCv: CampaignCvView | null;
  /**
   * Card counters (spec §4.5). Opportunities discovered and the last discovery run come
   * from M8's tables, applications prepared from M9's. lastExecutionAt is null until a
   * discovery run has happened.
   */
  progress: {
    opportunitiesDiscovered: number | null;
    applicationsPrepared: number | null;
    lastExecutionAt: string | null;
  };
  counts: { context: number; facts: number };
  permissions: CampaignPermissions;
}

interface CampaignRow {
  id: string;
  name: string;
  target_role: string;
  target_industry: string | null;
  target_location: string | null;
  work_arrangements: WorkArrangement[];
  employment_types: EmploymentType[];
  experience_level: CampaignExperienceLevel | null;
  salary_min: number | null;
  salary_max: number | null;
  salary_currency: string | null;
  salary_period: SalaryPeriod | null;
  target_companies: string[];
  excluded_companies: string[];
  excluded_industries: string[];
  required_skills: string[];
  preferred_skills: string[];
  instructions: string | null;
  status: CampaignStatus;
  status_changed_at: Date;
  archived_at: Date | null;
  discovery_frequency: DiscoveryFrequency;
  automation_mode: AutomationMode;
  automation_daily_cap: number | null;
  automation_allowed_actions: ExternalActionType[];
  automation_allowed_destinations: string[];
  automation_set_by: string | null;
  automation_set_at: Date | null;
  manual_approval: boolean | null;
  created_by: string | null;
  created_at: Date;
  updated_at: Date;
  context_count: number;
  fact_count: number;
  opportunity_count: number;
  application_count: number;
  last_run_at: Date | null;
}

interface CampaignCvRow {
  campaign_id: string;
  cv_id: string;
  is_primary: boolean;
  title: string;
  version_id: string | null;
  version_number: number | null;
  original_filename: string | null;
}

function toCampaign(
  r: CampaignRow,
  cvRows: CampaignCvRow[],
  role: WorkspaceRole,
  userId: string,
): CampaignView {
  const cvs = cvRows
    .filter((c) => c.campaign_id === r.id)
    .map((c): CampaignCvView => ({
      cvId: c.cv_id,
      title: c.title,
      isPrimary: c.is_primary,
      currentVersion:
        c.version_id === null
          ? null
          : {
              id: c.version_id,
              versionNumber: c.version_number!,
              originalFilename: c.original_filename!,
            },
    }))
    .sort((a, b) => Number(b.isPrimary) - Number(a.isPrimary) || a.title.localeCompare(b.title));
  return {
    id: r.id,
    name: r.name,
    targetRole: r.target_role,
    targetIndustry: r.target_industry,
    targetLocation: r.target_location,
    workArrangements: r.work_arrangements,
    employmentTypes: r.employment_types,
    experienceLevel: r.experience_level,
    salary:
      r.salary_currency === null
        ? null
        : {
            min: r.salary_min,
            max: r.salary_max,
            currency: r.salary_currency,
            period: r.salary_period!,
          },
    targetCompanies: r.target_companies,
    excludedCompanies: r.excluded_companies,
    excludedIndustries: r.excluded_industries,
    requiredSkills: r.required_skills,
    preferredSkills: r.preferred_skills,
    instructions: r.instructions,
    status: r.status,
    statusChangedAt: iso(r.status_changed_at)!,
    archivedAt: iso(r.archived_at),
    executionSettings: { discoveryFrequency: r.discovery_frequency },
    automation: {
      mode: r.automation_mode,
      dailyCap: r.automation_daily_cap,
      allowedActions: r.automation_allowed_actions,
      allowedDestinations: r.automation_allowed_destinations,
      setBy: r.automation_set_by,
      setAt: iso(r.automation_set_at),
    },
    manualApproval: r.manual_approval === true,
    createdBy: r.created_by,
    createdAt: iso(r.created_at)!,
    updatedAt: iso(r.updated_at)!,
    cvs,
    primaryCv: cvs.find((c) => c.isPrimary) ?? null,
    progress: {
      opportunitiesDiscovered: r.opportunity_count,
      applicationsPrepared: r.application_count,
      lastExecutionAt: iso(r.last_run_at),
    },
    counts: { context: r.context_count, facts: r.fact_count },
    permissions: campaignPermissions(role, { status: r.status, createdBy: r.created_by }, userId),
  };
}

export type CampaignFilter = 'current' | 'archived' | 'all';

async function loadCampaigns(
  tx: Tx,
  workspaceId: string,
  role: WorkspaceRole,
  userId: string,
  opts: { campaignId?: string; filter?: CampaignFilter } = {},
): Promise<CampaignView[]> {
  const filter = opts.filter ?? 'all';
  const rows = await tx<CampaignRow[]>`
    select c.*,
      (select w.manual_approval from public.workspaces w where w.id = c.workspace_id) as manual_approval,
      (select count(*)::int from public.campaign_context x where x.campaign_id = c.id) as context_count,
      (select count(*)::int from public.professional_facts f where f.campaign_id = c.id) as fact_count,
      (select count(*)::int from public.opportunities o where o.campaign_id = c.id) as opportunity_count,
      (select count(*)::int from public.applications a where a.campaign_id = c.id) as application_count,
      (select max(coalesce(r.finished_at, r.started_at, r.created_at))
         from public.opportunity_discovery_runs r where r.campaign_id = c.id) as last_run_at
    from public.campaigns c
    where c.workspace_id = ${workspaceId}
      ${opts.campaignId ? tx`and c.id = ${opts.campaignId}` : tx``}
      ${filter === 'current' ? tx`and c.status <> 'archived'` : tx``}
      ${filter === 'archived' ? tx`and c.status = 'archived'` : tx``}
    order by case c.status when 'active' then 0 when 'paused' then 1 else 2 end, c.created_at desc`;
  if (rows.length === 0) return [];
  const cvRows = await tx<CampaignCvRow[]>`
    select x.campaign_id, x.cv_id, x.is_primary, cv.title,
           v.id as version_id, v.version_number, v.original_filename
    from public.campaign_cvs x
    join public.cvs cv on cv.id = x.cv_id
    left join public.cv_versions v on v.id = cv.current_version_id
    where x.campaign_id in ${tx(rows.map((r) => r.id))}`;
  return rows.map((r) => toCampaign(r, cvRows, role, userId));
}

export async function listCampaigns(
  sql: Sql,
  actor: UserActor,
  workspaceId: string,
  filter: CampaignFilter = 'current',
): Promise<CampaignView[]> {
  const m = await requireMembership(sql, actor, workspaceId);
  return call(sql, actor, (tx) => loadCampaigns(tx, workspaceId, m.role, actor.userId, { filter }));
}

export async function getCampaign(
  sql: Sql,
  actor: UserActor,
  workspaceId: string,
  campaignId: string,
): Promise<CampaignView> {
  const m = await requireMembership(sql, actor, workspaceId);
  const [campaign] = await call(sql, actor, (tx) =>
    loadCampaigns(tx, workspaceId, m.role, actor.userId, { campaignId }),
  );
  if (!campaign) throw campaignError('campaign_not_found');
  return campaign;
}

// ---------------------------------------------------------------------------
// Campaign CRUD and lifecycle
// ---------------------------------------------------------------------------

export async function createCampaign(
  sql: Sql,
  actor: UserActor,
  workspaceId: string,
  input: CreateCampaignInput,
): Promise<CampaignView> {
  const m = await requireMembership(sql, actor, workspaceId);
  const { automation, ...rest } = input;
  if (automation && !canSetAutomationMode(m.role, automation.mode)) {
    throw campaignError('automation_forbidden');
  }
  const fields = toCampaignFields(rest);
  // One transaction: the campaign never exists without the automation mode asked for.
  const id = await call(sql, actor, async (tx) => {
    const [row] = await tx<{ id: string }[]>`
      select private.create_campaign(${workspaceId}, ${tx.json(fields as never)}) as id`;
    // New campaigns start on full Autopilot (phase 5, set in the database); a mode asked for
    // here, including Ask first, replaces that default.
    if (automation) {
      await setAutomationTx(tx, row!.id, automation);
    }
    return row!.id;
  });
  return getCampaign(sql, actor, workspaceId, id);
}

const setAutomationTx = (tx: Tx, campaignId: string, a: AutomationInput) =>
  tx`select private.set_campaign_automation(${campaignId}, ${a.mode}, ${a.dailyCap},
       ${a.allowedActions}::text[], ${a.allowedDestinations}::text[])`;

/** Change the automation permission (limited/full: owner or admin only; audited). */
export async function setCampaignAutomation(
  sql: Sql,
  actor: UserActor,
  workspaceId: string,
  campaignId: string,
  input: AutomationInput,
): Promise<CampaignView> {
  const m = await requireMembership(sql, actor, workspaceId);
  await getCampaign(sql, actor, workspaceId, campaignId);
  if (!canSetAutomationMode(m.role, input.mode)) throw campaignError('automation_forbidden');
  await call(sql, actor, (tx) => setAutomationTx(tx, campaignId, input));
  return getCampaign(sql, actor, workspaceId, campaignId);
}

export async function updateCampaign(
  sql: Sql,
  actor: UserActor,
  workspaceId: string,
  campaignId: string,
  input: UpdateCampaignInput,
): Promise<CampaignView> {
  await getCampaign(sql, actor, workspaceId, campaignId); // 404 across workspaces
  const fields = toCampaignFields(input);
  await call(
    sql,
    actor,
    (tx) => tx`select private.update_campaign(${campaignId}, ${tx.json(fields as never)})`,
  );
  return getCampaign(sql, actor, workspaceId, campaignId);
}

export async function setCampaignStatus(
  sql: Sql,
  actor: UserActor,
  workspaceId: string,
  campaignId: string,
  action: StatusAction,
): Promise<CampaignView> {
  await getCampaign(sql, actor, workspaceId, campaignId);
  await call(sql, actor, (tx) => tx`select private.set_campaign_status(${campaignId}, ${action})`);
  return getCampaign(sql, actor, workspaceId, campaignId);
}

export async function deleteCampaign(
  sql: Sql,
  actor: UserActor,
  workspaceId: string,
  campaignId: string,
  confirmName: string,
): Promise<void> {
  await getCampaign(sql, actor, workspaceId, campaignId);
  await call(sql, actor, (tx) => tx`select private.delete_campaign(${campaignId}, ${confirmName})`);
}

export async function setCampaignCvs(
  sql: Sql,
  actor: UserActor,
  workspaceId: string,
  campaignId: string,
  input: SetCampaignCvsInput,
): Promise<CampaignView> {
  await getCampaign(sql, actor, workspaceId, campaignId);
  await call(
    sql,
    actor,
    (tx) =>
      tx`select private.set_campaign_cvs(${campaignId}, ${input.cvIds}::uuid[], ${input.primaryCvId})`,
  );
  return getCampaign(sql, actor, workspaceId, campaignId);
}

// ---------------------------------------------------------------------------
// Campaign context records
// ---------------------------------------------------------------------------

export interface CampaignContextView {
  id: string;
  campaignId: string;
  kind: ContextKind;
  body: string;
  source: 'user' | 'agent';
  verificationStatus: 'user_provided' | 'ai_inferred_unverified' | 'user_verified';
  confidence: number | null;
  /** For assistant suggestions: the quote from the user's own message that supports it. */
  evidence: string | null;
  scope: 'campaign';
  reviewAfter: string | null;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
}

interface ContextRow {
  id: string;
  campaign_id: string;
  kind: ContextKind;
  body: string;
  source: CampaignContextView['source'];
  verification_status: CampaignContextView['verificationStatus'];
  confidence: string | null;
  evidence: string | null;
  review_after: Date | null;
  created_by: string | null;
  created_at: Date;
  updated_at: Date;
}

const toContext = (r: ContextRow): CampaignContextView => ({
  id: r.id,
  campaignId: r.campaign_id,
  kind: r.kind,
  body: r.body,
  source: r.source,
  verificationStatus: r.verification_status,
  confidence: r.confidence === null ? null : Number(r.confidence),
  evidence: r.evidence ?? null,
  scope: 'campaign',
  reviewAfter: iso(r.review_after),
  createdBy: r.created_by,
  createdAt: iso(r.created_at)!,
  updatedAt: iso(r.updated_at)!,
});

async function contextInCampaign(
  sql: Sql,
  actor: UserActor,
  campaignId: string,
  entryId: string,
): Promise<CampaignContextView> {
  const row = await call(sql, actor, async (tx) => {
    const [r] = await tx<ContextRow[]>`
      select * from public.campaign_context where id = ${entryId} and campaign_id = ${campaignId}`;
    return r;
  });
  if (!row) throw campaignError('campaign_context_not_found');
  return toContext(row);
}

const reviewDate = (d: string | null | undefined) =>
  d === undefined || d === null ? null : new Date(`${d}T00:00:00Z`);

export async function addCampaignContext(
  sql: Sql,
  actor: UserActor,
  workspaceId: string,
  campaignId: string,
  input: AddContextInput,
): Promise<CampaignContextView> {
  await getCampaign(sql, actor, workspaceId, campaignId);
  const id = await call(sql, actor, async (tx) => {
    const [row] = await tx<{ id: string }[]>`
      select private.add_campaign_context(${campaignId}, ${input.kind}, ${input.body},
                                          ${reviewDate(input.reviewAfter)}) as id`;
    return row!.id;
  });
  return contextInCampaign(sql, actor, campaignId, id);
}

export async function updateCampaignContext(
  sql: Sql,
  actor: UserActor,
  workspaceId: string,
  campaignId: string,
  entryId: string,
  input: UpdateContextInput,
): Promise<CampaignContextView> {
  await getCampaign(sql, actor, workspaceId, campaignId);
  await contextInCampaign(sql, actor, campaignId, entryId);
  await call(
    sql,
    actor,
    (tx) => tx`select private.update_campaign_context(${entryId}, ${input.kind ?? null},
                 ${input.body ?? null}, ${reviewDate(input.reviewAfter)}, ${input.reviewAfter === null})`,
  );
  return contextInCampaign(sql, actor, campaignId, entryId);
}

/** Confirm an assistant suggestion as-is (it becomes user_verified; audited). */
export async function confirmCampaignContext(
  sql: Sql,
  actor: UserActor,
  workspaceId: string,
  campaignId: string,
  entryId: string,
): Promise<CampaignContextView> {
  await getCampaign(sql, actor, workspaceId, campaignId);
  await contextInCampaign(sql, actor, campaignId, entryId);
  await call(sql, actor, (tx) => tx`select private.confirm_campaign_context(${entryId})`);
  return contextInCampaign(sql, actor, campaignId, entryId);
}

export async function deleteCampaignContext(
  sql: Sql,
  actor: UserActor,
  workspaceId: string,
  campaignId: string,
  entryId: string,
): Promise<void> {
  await getCampaign(sql, actor, workspaceId, campaignId);
  await contextInCampaign(sql, actor, campaignId, entryId);
  await call(sql, actor, (tx) => tx`select private.delete_campaign_context(${entryId})`);
}

// ---------------------------------------------------------------------------
// Campaign-scoped facts
// ---------------------------------------------------------------------------

async function campaignFact(
  sql: Sql,
  actor: UserActor,
  campaignId: string,
  factId: string,
): Promise<FactView> {
  const row = await call(sql, actor, async (tx) => {
    const [r] = await tx<FactRow[]>`
      select * from public.professional_facts
      where id = ${factId} and campaign_id = ${campaignId} and scope = 'campaign'`;
    return r;
  });
  if (!row) throw identityError('fact_not_found');
  return toFact(row);
}

export async function addCampaignFact(
  sql: Sql,
  actor: UserActor,
  workspaceId: string,
  campaignId: string,
  input: AddFactInput,
): Promise<FactView> {
  await getCampaign(sql, actor, workspaceId, campaignId);
  const id = await call(sql, actor, async (tx) => {
    const [row] = await tx<{ id: string }[]>`
      select private.add_campaign_fact(${campaignId}, ${input.category},
                                       ${tx.json(input.value as never)}) as id`;
    return row!.id;
  });
  return campaignFact(sql, actor, campaignId, id);
}

export async function editCampaignFact(
  sql: Sql,
  actor: UserActor,
  workspaceId: string,
  campaignId: string,
  factId: string,
  value: Record<string, unknown>,
): Promise<FactView> {
  await getCampaign(sql, actor, workspaceId, campaignId);
  const fact = await campaignFact(sql, actor, campaignId, factId);
  let parsed: Record<string, unknown>;
  try {
    parsed = parseFactValue(fact.category, value);
  } catch (error) {
    throw identityError('invalid_fact', { cause: error });
  }
  await call(
    sql,
    actor,
    (tx) => tx`select private.update_campaign_fact(${factId}, ${tx.json(parsed as never)})`,
  );
  return campaignFact(sql, actor, campaignId, factId);
}

export async function deleteCampaignFact(
  sql: Sql,
  actor: UserActor,
  workspaceId: string,
  campaignId: string,
  factId: string,
): Promise<void> {
  await getCampaign(sql, actor, workspaceId, campaignId);
  await campaignFact(sql, actor, campaignId, factId);
  await call(sql, actor, (tx) => tx`select private.delete_campaign_fact(${factId})`);
}

/** Explicitly copy a campaign fact into the professional identity (never automatic). */
export async function promoteCampaignFact(
  sql: Sql,
  actor: UserActor,
  workspaceId: string,
  campaignId: string,
  factId: string,
): Promise<{ profileFactId: string }> {
  await getCampaign(sql, actor, workspaceId, campaignId);
  await campaignFact(sql, actor, campaignId, factId);
  const profileFactId = await call(sql, actor, async (tx) => {
    const [row] = await tx<{ id: string }[]>`select private.promote_campaign_fact(${factId}) as id`;
    return row!.id;
  });
  return { profileFactId };
}

// ---------------------------------------------------------------------------
// The context a campaign may use (hook for the agent, M6, and applications, M9)
// ---------------------------------------------------------------------------

export interface CampaignContextBundle {
  campaign: CampaignView;
  /** This campaign's own context records. */
  context: CampaignContextView[];
  /** This campaign's own facts (scope = campaign). Never another campaign's. */
  campaignFacts: FactView[];
  /**
   * Identity facts the campaign may draw on: user-provided or user-verified, never
   * unverified suggestions, and portfolio-sourced facts only when an owner/admin
   * authorised reuse of that portfolio source (spec §7).
   */
  identityFacts: FactView[];
  /** Confirmed portfolio projects from sources with reuse authorised. */
  portfolioProjects: PortfolioProjectView[];
}

export async function getCampaignContext(
  sql: Sql,
  actor: UserActor,
  workspaceId: string,
  campaignId: string,
): Promise<CampaignContextBundle> {
  const campaign = await getCampaign(sql, actor, workspaceId, campaignId);
  const [rows, portfolioProjects] = await Promise.all([
    call(sql, actor, async (tx) => {
      const context = await tx<ContextRow[]>`
        select * from public.campaign_context where campaign_id = ${campaignId}
        order by created_at`;
      const campaignFacts = await tx<FactRow[]>`
        select * from public.professional_facts
        where campaign_id = ${campaignId} and scope = 'campaign' and rejected_at is null
        order by category, created_at`;
      const identityFacts = await tx<FactRow[]>`
        select f.* from public.professional_facts f
        left join public.portfolio_sources s on s.id = f.source_portfolio_source_id
        where f.workspace_id = ${workspaceId} and f.scope <> 'campaign'
          and f.rejected_at is null
          and f.verification_status in ('user_provided', 'user_verified')
          and (f.source <> 'portfolio' or s.reuse_authorized is true)
        order by f.category, f.created_at`;
      return { context, campaignFacts, identityFacts };
    }),
    listReusablePortfolioProjects(sql, actor, workspaceId),
  ]);
  return {
    campaign,
    context: rows.context.map(toContext),
    campaignFacts: rows.campaignFacts.map(toFact),
    identityFacts: rows.identityFacts.map(toFact),
    portfolioProjects,
  };
}
