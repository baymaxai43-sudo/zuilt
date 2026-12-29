import { AiProviderError, type AiProvider } from '@zuilt/ai';
import { getCampaignContext, type CampaignContextBundle } from '@zuilt/campaigns';
import {
  approvalDecision,
  EXTERNAL_ACTION_TYPES,
  type ApprovalReason,
  type AutomationMode,
  type CampaignAutomation,
  type ExternalActionType,
} from '@zuilt/campaigns/model';
import { withUserContext, type Sql, type Tx, type UserActor } from '@zuilt/db';
import { AppError } from '@zuilt/errors';
import { toOpportunity, type OpportunityView } from '@zuilt/opportunities';
import { requireMembership } from '@zuilt/workspaces';
import { applicationError, mapApplicationDbErrors } from './errors';
import {
  assembleGenerated,
  assembleUserEdit,
  buildMessages,
  groundingContext,
  RESPONSE_SCHEMAS,
  type DocumentContent,
} from './generation';
import { buildGroundingSources, userFullName, type GroundingReport } from './grounding';
import {
  canDraft,
  type ApplicationStage,
  type ApprovalStatus,
  type AuthorizationKind,
  type DocumentKind,
} from './model';
import type {
  ApplicationFilter,
  ApprovalFilter,
  CreateApplicationInput,
  DecideApprovalInput,
  GenerateDocumentInput,
  RequestApprovalInput,
  SaveDocumentInput,
  ScheduleFollowUpInput,
  SetApplicationStageInput,
} from './schemas';

/**
 * Application services (spec §9, §11, M9). Reads under RLS, writes through the private.*
 * functions inside withUserContext; membership is checked first for clean 404/403s and
 * the database re-checks everything, enforces the automation permission and audits every
 * write. Nothing here sends or submits anything outside ZUILT.
 */

const iso = (v: Date | string | null | undefined): string | null =>
  v === null || v === undefined ? null : new Date(v).toISOString();

const call = <T>(sql: Sql, actor: UserActor, fn: (tx: Tx) => Promise<T>) =>
  mapApplicationDbErrors(withUserContext(sql, actor, fn));

// ---------------------------------------------------------------------------
// Views
// ---------------------------------------------------------------------------

export interface DocumentSummary {
  id: string;
  kind: DocumentKind;
  version: number;
  generatedBy: 'ai' | 'user';
  groundingStatus: 'grounded' | 'needs_review' | 'user_edited';
  createdAt: string;
}

export interface DocumentView extends DocumentSummary {
  content: DocumentContent;
  body: string;
  contentSha256: string;
  grounding: GroundingReport;
  createdBy: string | null;
}

export interface PersonRef {
  id: string;
  name: string | null;
}

export interface ApprovalView {
  id: string;
  applicationId: string;
  campaignId: string;
  actionType: ExternalActionType;
  destination: string;
  destinationHost: string | null;
  status: ApprovalStatus;
  authorizationKind: AuthorizationKind | null;
  automationMode: AutomationMode;
  decisionReason: string;
  payloadSummary: {
    opportunityTitle?: string;
    company?: string | null;
    actionType?: string;
    destination?: string;
    cvLabel?: string | null;
    documents?: { id: string; kind: DocumentKind; version: number; sha256: string }[];
  };
  payloadSha256: string;
  documentIds: string[];
  requestedBy: PersonRef | null;
  requestedAt: string;
  decidedBy: PersonRef | null;
  decidedAt: string | null;
  decisionNote: string | null;
  executionStatus: 'not_started' | 'in_progress' | 'succeeded' | 'failed' | 'skipped';
  executedAt: string | null;
  /** M10: ZUILT carrying the action out (emails sent with the requester's Gmail). */
  execution: ApprovalExecutionView | null;
  /** Whether the viewer may approve, reject or cancel it now. */
  canDecide: boolean;
  /** Present in workspace lists. */
  opportunityTitle?: string;
  company?: string | null;
  campaignName?: string;
}

export type ApprovalExecutionStatus =
  | 'queued'
  | 'waiting_for_connection'
  | 'sending'
  | 'sent'
  | 'failed'
  | 'outcome_unknown'
  | 'skipped'
  | 'cancelled';

export interface ApprovalExecutionView {
  id: string;
  status: ApprovalExecutionStatus;
  /** Stable slug explaining the status (never a provider message). */
  reason: string | null;
  scheduledFor: string;
  attempts: number;
  finishedAt: string | null;
  provider: 'gmail';
}

export type FollowUpStatus =
  | 'awaiting_approval'
  | 'scheduled'
  | 'waiting_for_connection'
  | 'sending'
  | 'sent'
  | 'not_sent'
  | 'outcome_unknown'
  | 'cancelled';

export interface FollowUpView {
  id: string;
  applicationId: string;
  recipient: string;
  scheduledFor: string;
  note: string | null;
  status: FollowUpStatus;
  approvalId: string | null;
  createdBy: PersonRef | null;
  createdAt: string;
  cancelledAt: string | null;
  /** Whether the viewer may cancel it now. */
  canCancel: boolean;
}

export interface ApplicationSummary {
  id: string;
  campaignId: string;
  campaignName: string;
  opportunity: {
    id: string;
    title: string;
    company: string | null;
    location: string | null;
    applicationUrl: string;
    sourceHost: string;
    matchScore: number | null;
  };
  stage: ApplicationStage;
  stageChangedAt: string;
  cvLabel: string | null;
  appliedAt: string | null;
  appliedVia: 'manual' | 'zuilt' | null;
  documents: DocumentSummary[];
  pendingApprovals: number;
  createdAt: string;
  updatedAt: string;
}

export interface ApplicationEventView {
  id: string;
  kind: string;
  detail: Record<string, unknown>;
  actor: PersonRef | null;
  createdAt: string;
}

export interface ApplicationDetail {
  application: ApplicationSummary & {
    cvId: string | null;
    cvVersionId: string | null;
    notes: string | null;
  };
  opportunity: OpportunityView;
  campaign: {
    id: string;
    name: string;
    status: string;
    targetRole: string;
    automation: CampaignAutomation;
    cvs: { cvId: string; title: string; isPrimary: boolean }[];
  };
  /** Latest version of each kind. */
  documents: DocumentView[];
  /** Every version, newest first (no content). */
  versions: DocumentSummary[];
  approvals: ApprovalView[];
  followUps: FollowUpView[];
  events: ApplicationEventView[];
  /** What asking for each action would do right now (the database decides for real). */
  approvalPreview: Record<ExternalActionType, { required: boolean; reason: ApprovalReason }>;
  /** emailSending: this deployment can send approved emails with a member's Gmail (M10). */
  capabilities: { aiConfigured: boolean; externalExecution: boolean; emailSending: boolean };
}

interface ApplicationRow {
  id: string;
  campaign_id: string;
  campaign_name: string;
  opportunity_id: string;
  opp_title: string;
  opp_company: string | null;
  opp_location: string | null;
  opp_application_url: string;
  opp_source_host: string;
  opp_match_score: number | null;
  stage: ApplicationStage;
  stage_changed_at: Date;
  cv_id: string | null;
  cv_version_id: string | null;
  cv_label: string | null;
  applied_at: Date | null;
  applied_via: 'manual' | 'zuilt' | null;
  notes: string | null;
  pending_approvals: number;
  created_at: Date;
  updated_at: Date;
}

interface DocumentRow {
  id: string;
  application_id: string;
  kind: DocumentKind;
  version: number;
  content: DocumentContent;
  body: string;
  content_sha256: string;
  generated_by: 'ai' | 'user';
  grounding_status: DocumentSummary['groundingStatus'];
  grounding: GroundingReport;
  created_by: string | null;
  created_at: Date;
}

interface ApprovalRow {
  id: string;
  application_id: string;
  campaign_id: string;
  action_type: ExternalActionType;
  destination: string;
  destination_host: string | null;
  status: ApprovalStatus;
  authorization_kind: AuthorizationKind | null;
  automation_mode: AutomationMode;
  decision_reason: string;
  payload_summary: ApprovalView['payloadSummary'];
  payload_sha256: string;
  document_ids: string[];
  requested_by: string | null;
  requested_by_name: string | null;
  requested_at: Date;
  decided_by: string | null;
  decided_by_name: string | null;
  decided_at: Date | null;
  decision_note: string | null;
  execution_status: ApprovalView['executionStatus'];
  executed_at: Date | null;
  x_id: string | null;
  x_status: ApprovalExecutionStatus | null;
  x_reason: string | null;
  x_scheduled_for: Date | null;
  x_attempts: number | null;
  x_finished_at: Date | null;
  opportunity_title?: string;
  company?: string | null;
  campaign_name?: string;
}

const toSummaryDoc = (d: DocumentRow): DocumentSummary => ({
  id: d.id,
  kind: d.kind,
  version: d.version,
  generatedBy: d.generated_by,
  groundingStatus: d.grounding_status,
  createdAt: iso(d.created_at)!,
});

const toDocument = (d: DocumentRow): DocumentView => ({
  ...toSummaryDoc(d),
  content: d.content,
  body: d.body,
  contentSha256: d.content_sha256,
  grounding: d.grounding,
  createdBy: d.created_by,
});

function toApproval(r: ApprovalRow, viewer: { userId: string; role: string }): ApprovalView {
  const open =
    r.status === 'pending' || (r.status === 'approved' && r.execution_status === 'not_started');
  return {
    id: r.id,
    applicationId: r.application_id,
    campaignId: r.campaign_id,
    actionType: r.action_type,
    destination: r.destination,
    destinationHost: r.destination_host,
    status: r.status,
    authorizationKind: r.authorization_kind,
    automationMode: r.automation_mode,
    decisionReason: r.decision_reason,
    payloadSummary: r.payload_summary,
    payloadSha256: r.payload_sha256,
    documentIds: r.document_ids,
    requestedBy: r.requested_by ? { id: r.requested_by, name: r.requested_by_name } : null,
    requestedAt: iso(r.requested_at)!,
    decidedBy: r.decided_by ? { id: r.decided_by, name: r.decided_by_name } : null,
    decidedAt: iso(r.decided_at),
    decisionNote: r.decision_note,
    executionStatus: r.execution_status,
    executedAt: iso(r.executed_at),
    execution: r.x_id
      ? {
          id: r.x_id,
          status: r.x_status!,
          reason: r.x_reason,
          scheduledFor: iso(r.x_scheduled_for)!,
          attempts: r.x_attempts ?? 0,
          finishedAt: iso(r.x_finished_at),
          provider: 'gmail',
        }
      : null,
    canDecide: open && (viewer.role !== 'member' || r.requested_by === viewer.userId),
    ...(r.opportunity_title !== undefined
      ? {
          opportunityTitle: r.opportunity_title,
          company: r.company ?? null,
          campaignName: r.campaign_name,
        }
      : {}),
  };
}

function toSummary(r: ApplicationRow, docs: DocumentRow[]): ApplicationSummary {
  const latest = new Map<DocumentKind, DocumentRow>();
  for (const d of docs) {
    if (d.application_id !== r.id) continue;
    const cur = latest.get(d.kind);
    if (!cur || d.version > cur.version) latest.set(d.kind, d);
  }
  return {
    id: r.id,
    campaignId: r.campaign_id,
    campaignName: r.campaign_name,
    opportunity: {
      id: r.opportunity_id,
      title: r.opp_title,
      company: r.opp_company,
      location: r.opp_location,
      applicationUrl: r.opp_application_url,
      sourceHost: r.opp_source_host,
      matchScore: r.opp_match_score,
    },
    stage: r.stage,
    stageChangedAt: iso(r.stage_changed_at)!,
    cvLabel: r.cv_label,
    appliedAt: iso(r.applied_at),
    appliedVia: r.applied_via,
    documents: [...latest.values()].map(toSummaryDoc),
    pendingApprovals: r.pending_approvals,
    createdAt: iso(r.created_at)!,
    updatedAt: iso(r.updated_at)!,
  };
}

const APPLICATION_SELECT = (tx: Tx) => tx`
  select a.*, c.name as campaign_name,
    o.title as opp_title, o.company as opp_company, o.location as opp_location,
    o.application_url as opp_application_url, o.source_host as opp_source_host,
    o.match_score as opp_match_score,
    (select count(*)::int from public.approvals p
      where p.application_id = a.id and p.status = 'pending') as pending_approvals
  from public.applications a
  join public.campaigns c on c.id = a.campaign_id
  join public.opportunities o on o.id = a.opportunity_id`;

const APPROVAL_SELECT = (tx: Tx) => tx`
  select p.*,
    coalesce(rp.display_name, ru.email::text) as requested_by_name,
    coalesce(dp.display_name, du.email::text) as decided_by_name,
    x.id as x_id, x.status as x_status, x.last_error as x_reason,
    x.scheduled_for as x_scheduled_for, x.attempts as x_attempts, x.finished_at as x_finished_at
  from public.approvals p
  left join public.approval_executions x on x.approval_id = p.id
  left join public.users ru on ru.id = p.requested_by
  left join public.user_profiles rp on rp.user_id = p.requested_by
  left join public.users du on du.id = p.decided_by
  left join public.user_profiles dp on dp.user_id = p.decided_by`;

interface FollowUpRow {
  id: string;
  application_id: string;
  recipient: string;
  scheduled_for: Date;
  note: string | null;
  approval_id: string | null;
  created_by: string | null;
  created_by_name: string | null;
  created_at: Date;
  cancelled_at: Date | null;
  a_status: ApprovalStatus | null;
  a_execution_status: ApprovalView['executionStatus'] | null;
  a_requested_by: string | null;
  x_status: ApprovalExecutionStatus | null;
}

const FOLLOW_UP_SELECT = (tx: Tx) => tx`
  select f.id, f.application_id, f.recipient, f.scheduled_for, f.note, f.approval_id,
    f.created_by, f.created_at, f.cancelled_at,
    coalesce(cp.display_name, cu.email::text) as created_by_name,
    p.status as a_status, p.execution_status as a_execution_status,
    p.requested_by as a_requested_by, x.status as x_status
  from public.follow_ups f
  left join public.approvals p on p.id = f.approval_id
  left join public.approval_executions x on x.approval_id = f.approval_id
  left join public.users cu on cu.id = f.created_by
  left join public.user_profiles cp on cp.user_id = f.created_by`;

/** A follow-up's status, from its approval and execution (never stored twice). */
export function followUpStatus(r: {
  cancelled_at: Date | string | null;
  a_status: ApprovalStatus | null;
  a_execution_status: ApprovalView['executionStatus'] | null;
  x_status: ApprovalExecutionStatus | null;
}): FollowUpStatus {
  if (r.x_status === 'sent') return 'sent';
  if (r.x_status === 'sending') return 'sending';
  if (r.x_status === 'outcome_unknown') return 'outcome_unknown';
  if (
    r.cancelled_at ||
    r.a_status === 'cancelled' ||
    r.a_status === 'rejected' ||
    r.a_status === 'superseded'
  )
    return 'cancelled';
  if (r.x_status === 'failed' || r.x_status === 'skipped') return 'not_sent';
  if (r.a_status === 'pending' || r.a_status === null) return 'awaiting_approval';
  if (r.x_status === 'waiting_for_connection') return 'waiting_for_connection';
  if (r.a_execution_status === 'failed' || r.a_execution_status === 'skipped') return 'not_sent';
  return 'scheduled';
}

function toFollowUp(r: FollowUpRow, viewer: { userId: string; role: string }): FollowUpView {
  const status = followUpStatus(r);
  const open = ['awaiting_approval', 'scheduled', 'waiting_for_connection'].includes(status);
  return {
    id: r.id,
    applicationId: r.application_id,
    recipient: r.recipient,
    scheduledFor: iso(r.scheduled_for)!,
    note: r.note,
    status,
    approvalId: r.approval_id,
    createdBy: r.created_by ? { id: r.created_by, name: r.created_by_name } : null,
    createdAt: iso(r.created_at)!,
    cancelledAt: iso(r.cancelled_at),
    canCancel:
      open && (viewer.role !== 'member' || (r.a_requested_by ?? r.created_by) === viewer.userId),
  };
}

async function documentsFor(tx: Tx, ids: string[], latestOnly = true): Promise<DocumentRow[]> {
  if (ids.length === 0) return [];
  return latestOnly
    ? tx<DocumentRow[]>`
        select d.id, d.application_id, d.kind, d.version, d.generated_by, d.grounding_status,
               d.created_at, null::jsonb as content, '' as body, '' as content_sha256,
               '{}'::jsonb as grounding, d.created_by
        from public.application_documents d
        where d.application_id in ${tx(ids)}
          and d.version = (select max(x.version) from public.application_documents x
                           where x.application_id = d.application_id and x.kind = d.kind)`
    : tx<DocumentRow[]>`
        select * from public.application_documents d
        where d.application_id in ${tx(ids)} order by d.kind, d.version desc`;
}

async function loadApplicationRow(tx: Tx, workspaceId: string, applicationId: string) {
  const [row] = await tx<ApplicationRow[]>`
    ${APPLICATION_SELECT(tx)}
    where a.id = ${applicationId} and a.workspace_id = ${workspaceId}`;
  if (!row) throw applicationError('application_not_found');
  return row;
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

export async function listApplications(
  sql: Sql,
  actor: UserActor,
  workspaceId: string,
  opts: { filter?: ApplicationFilter; campaignId?: string | null; limit?: number } = {},
): Promise<ApplicationSummary[]> {
  await requireMembership(sql, actor, workspaceId);
  const filter = opts.filter ?? 'active';
  const limit = Math.min(Math.max(opts.limit ?? 100, 1), 200);
  return call(sql, actor, async (tx) => {
    const rows = await tx<ApplicationRow[]>`
      ${APPLICATION_SELECT(tx)}
      where a.workspace_id = ${workspaceId}
        ${opts.campaignId ? tx`and a.campaign_id = ${opts.campaignId}` : tx``}
        ${filter === 'active' ? tx`and a.stage not in ('hired', 'not_selected', 'withdrawn')` : tx``}
        ${filter === 'closed' ? tx`and a.stage in ('hired', 'not_selected', 'withdrawn')` : tx``}
      order by (a.stage = 'pending_approval') desc, a.updated_at desc
      limit ${limit}`;
    const docs = await documentsFor(
      tx,
      rows.map((r) => r.id),
    );
    return rows.map((r) => toSummary(r, docs));
  });
}

export async function listApprovals(
  sql: Sql,
  actor: UserActor,
  workspaceId: string,
  opts: { filter?: ApprovalFilter; limit?: number } = {},
): Promise<ApprovalView[]> {
  const membership = await requireMembership(sql, actor, workspaceId);
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200);
  return call(sql, actor, async (tx) => {
    const rows = await tx<ApprovalRow[]>`
      select q.*, o.title as opportunity_title, o.company, c.name as campaign_name
      from (${APPROVAL_SELECT(tx)}) q
      join public.applications a on a.id = q.application_id
      join public.opportunities o on o.id = a.opportunity_id
      join public.campaigns c on c.id = q.campaign_id
      where q.workspace_id = ${workspaceId}
        ${opts.filter === 'all' ? tx`` : tx`and q.status = 'pending'`}
      order by q.requested_at desc
      limit ${limit}`;
    return rows.map((r) => toApproval(r, { userId: actor.userId, role: membership.role }));
  });
}

export async function getApplication(
  sql: Sql,
  actor: UserActor,
  workspaceId: string,
  applicationId: string,
  opts: { aiConfigured?: boolean; emailSending?: boolean } = {},
): Promise<ApplicationDetail> {
  const membership = await requireMembership(sql, actor, workspaceId);
  const base = await call(sql, actor, async (tx) => {
    const row = await loadApplicationRow(tx, workspaceId, applicationId);
    const docs = await documentsFor(tx, [row.id], false);
    const [opp] = await tx<Parameters<typeof toOpportunity>[0][]>`
      select * from public.opportunities where id = ${row.opportunity_id}`;
    const sources = await tx<Parameters<typeof toOpportunity>[1]>`
      select opportunity_id, url, provider, fetched_at from public.opportunity_sources
      where opportunity_id = ${row.opportunity_id} order by created_at`;
    const approvals = await tx<ApprovalRow[]>`
      ${APPROVAL_SELECT(tx)}
      where p.application_id = ${row.id} order by p.requested_at desc`;
    const events = await tx<
      {
        id: string;
        kind: string;
        detail: Record<string, unknown>;
        actor_user_id: string | null;
        actor_name: string | null;
        created_at: Date;
      }[]
    >`
      select e.id, e.kind, e.detail, e.actor_user_id, e.created_at,
        coalesce(up.display_name, u.email::text) as actor_name
      from public.application_events e
      left join public.users u on u.id = e.actor_user_id
      left join public.user_profiles up on up.user_id = e.actor_user_id
      where e.application_id = ${row.id} order by e.seq desc limit 100`;
    const followUps = await tx<FollowUpRow[]>`
      ${FOLLOW_UP_SELECT(tx)} where f.application_id = ${row.id}
      order by f.scheduled_for desc limit 50`;
    const [today] = await tx<{ n: number }[]>`
      select count(*)::int as n from public.approvals p
      where p.campaign_id = ${row.campaign_id} and p.status = 'approved'
        and p.decided_at > now() - interval '24 hours'`;
    return { row, docs, opp: opp!, sources, approvals, followUps, events, today: today!.n };
  });
  const campaign = (await getCampaignContext(sql, actor, workspaceId, base.row.campaign_id))
    .campaign;
  const latest = new Map<DocumentKind, DocumentRow>();
  for (const d of base.docs) if (!latest.has(d.kind)) latest.set(d.kind, d);
  const preview = Object.fromEntries(
    EXTERNAL_ACTION_TYPES.map((type) => [
      type,
      approvalDecision(
        campaign,
        { type, destination: type === 'submit_application' ? base.opp.application_url : null },
        { externalActionsToday: base.today },
      ),
    ]),
  ) as ApplicationDetail['approvalPreview'];
  return {
    application: {
      ...toSummary(base.row, base.docs),
      cvId: base.row.cv_id,
      cvVersionId: base.row.cv_version_id,
      notes: base.row.notes,
    },
    opportunity: toOpportunity(base.opp, base.sources),
    campaign: {
      id: campaign.id,
      name: campaign.name,
      status: campaign.status,
      targetRole: campaign.targetRole,
      automation: campaign.automation,
      cvs: campaign.cvs.map((c) => ({ cvId: c.cvId, title: c.title, isPrimary: c.isPrimary })),
    },
    documents: [...latest.values()].map(toDocument),
    versions: base.docs.map(toSummaryDoc),
    approvals: base.approvals.map((r) =>
      toApproval(r, { userId: actor.userId, role: membership.role }),
    ),
    followUps: base.followUps.map((r) =>
      toFollowUp(r, { userId: actor.userId, role: membership.role }),
    ),
    events: base.events.map((e) => ({
      id: e.id,
      kind: e.kind,
      detail: e.detail,
      actor: e.actor_user_id ? { id: e.actor_user_id, name: e.actor_name } : null,
      createdAt: iso(e.created_at)!,
    })),
    approvalPreview: preview,
    capabilities: {
      aiConfigured: opts.aiConfigured ?? false,
      externalExecution: opts.emailSending ?? false,
      emailSending: opts.emailSending ?? false,
    },
  };
}

// ---------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------

export async function createApplication(
  sql: Sql,
  actor: UserActor,
  workspaceId: string,
  campaignId: string,
  input: CreateApplicationInput,
): Promise<ApplicationSummary> {
  await requireMembership(sql, actor, workspaceId);
  return call(sql, actor, async (tx) => {
    const [opp] = await tx<{ id: string }[]>`
      select id from public.opportunities
      where id = ${input.opportunityId} and workspace_id = ${workspaceId}
        and campaign_id = ${campaignId}`;
    if (!opp) throw applicationError('application_not_found', { detail: 'opportunity' });
    const [created] = await tx<{ id: string }[]>`
      select private.create_application(${input.opportunityId}, ${input.cvId ?? null}) as id`;
    const row = await loadApplicationRow(tx, workspaceId, created!.id);
    return toSummary(row, []);
  });
}

export async function setApplicationCv(
  sql: Sql,
  actor: UserActor,
  workspaceId: string,
  applicationId: string,
  cvId: string,
): Promise<void> {
  await requireMembership(sql, actor, workspaceId);
  await call(sql, actor, async (tx) => {
    await loadApplicationRow(tx, workspaceId, applicationId);
    await tx`select private.set_application_cv(${applicationId}, ${cvId})`;
  });
}

interface GenerationScope {
  row: ApplicationRow;
  opportunity: OpportunityView;
  bundle: CampaignContextBundle;
}

async function generationScope(
  sql: Sql,
  actor: UserActor,
  workspaceId: string,
  applicationId: string,
): Promise<GenerationScope> {
  const { row, opp, sources } = await call(sql, actor, async (tx) => {
    const row = await loadApplicationRow(tx, workspaceId, applicationId);
    const [opp] = await tx<Parameters<typeof toOpportunity>[0][]>`
      select * from public.opportunities where id = ${row.opportunity_id}`;
    const sources = await tx<Parameters<typeof toOpportunity>[1]>`
      select opportunity_id, url, provider, fetched_at from public.opportunity_sources
      where opportunity_id = ${row.opportunity_id}`;
    return { row, opp: opp!, sources };
  });
  // The application's own campaign — never another campaign's context (spec §3.4).
  const bundle = await getCampaignContext(sql, actor, workspaceId, row.campaign_id);
  return { row, opportunity: toOpportunity(opp, sources), bundle };
}

function aiFailure(error: unknown): string {
  if (error instanceof AiProviderError) return error.reason;
  if (error instanceof AppError) {
    const reason = (error.details as { reason?: string } | undefined)?.reason;
    if (reason) return reason;
  }
  return 'internal_error';
}

/**
 * Write an AI draft for an application. Rate limited and recorded in ai_usage_events
 * (private.begin_application_ai_call); grounded against the user's provided/verified
 * information in the application's campaign; unsupported statements are removed and
 * listed. Returns the saved version.
 */
export async function generateApplicationDocument(
  sql: Sql,
  actor: UserActor,
  ai: AiProvider,
  workspaceId: string,
  applicationId: string,
  input: GenerateDocumentInput,
): Promise<DocumentView> {
  await requireMembership(sql, actor, workspaceId);
  const scope = await generationScope(sql, actor, workspaceId, applicationId);
  if (!canDraft(scope.row.stage, input.kind)) throw applicationError('application_closed');
  if (!ai.isConfigured()) throw applicationError('ai_not_configured');
  const sources = buildGroundingSources(scope.bundle, { cvVersionId: scope.row.cv_version_id });
  if (sources.filter((s) => s.type !== 'context').length === 0) {
    throw applicationError('profile_incomplete');
  }
  const generationInput = {
    request: {
      kind: input.kind,
      instructions: input.instructions ?? null,
      questions: input.questions,
      channel: input.channel,
      recipientName: input.recipientName ?? null,
    },
    bundle: scope.bundle,
    opportunity: scope.opportunity,
    sources,
    cvLabel: scope.row.cv_label,
    signature: userFullName(scope.bundle),
  };

  const usageId = await call(sql, actor, async (tx) => {
    const [r] = await tx<{ id: string }[]>`
      select private.begin_application_ai_call(${applicationId}, ${ai.name}, ${ai.model}) as id`;
    return r!.id;
  });
  const finish = (
    status: 'succeeded' | 'failed',
    reason: string | null,
    usage?: { inputTokens: number; outputTokens: number },
  ) =>
    call(
      sql,
      actor,
      (tx) =>
        tx`select private.finish_ai_call(${usageId}, ${status}, ${reason}, 1,
        ${usage?.inputTokens ?? null}, ${usage?.outputTokens ?? null})`,
    );

  let assembled;
  let result;
  try {
    result = await ai.generate({
      messages: buildMessages(generationInput),
      responseSchema: RESPONSE_SCHEMAS[input.kind],
      temperature: 0.3,
      maxOutputTokens: 2048,
    });
    assembled = assembleGenerated(generationInput, result.data);
  } catch (error) {
    await finish('failed', aiFailure(error), result?.usage).catch(() => undefined);
    if (error instanceof AppError && error.code !== 'INTERNAL_ERROR') {
      if (error instanceof AiProviderError)
        throw applicationError('ai_failed', { cause: error, detail: error.reason });
      throw error;
    }
    throw applicationError('ai_failed', { cause: error });
  }
  await finish('succeeded', null, result.usage);

  return call(sql, actor, async (tx) => {
    const [saved] = await tx<{ id: string }[]>`
      select private.save_application_document(
        ${applicationId}, ${input.kind}, ${tx.json(assembled.content as never)}, ${assembled.body},
        'ai', ${result.provider}, ${result.model}, ${usageId},
        ${tx.json(assembled.grounding as never)}, ${assembled.groundingStatus}) as id`;
    const [doc] = await tx<DocumentRow[]>`
      select * from public.application_documents where id = ${saved!.id}`;
    return toDocument(doc!);
  });
}

/** Save a person's own version of a draft (kept as written, with warnings). */
export async function saveApplicationDocument(
  sql: Sql,
  actor: UserActor,
  workspaceId: string,
  applicationId: string,
  input: SaveDocumentInput,
): Promise<DocumentView> {
  await requireMembership(sql, actor, workspaceId);
  const scope = await generationScope(sql, actor, workspaceId, applicationId);
  const sources = buildGroundingSources(scope.bundle, { cvVersionId: scope.row.cv_version_id });
  const edit = assembleUserEdit(
    input.kind,
    input.text,
    groundingContext(scope.bundle, scope.opportunity, sources),
  );
  return call(sql, actor, async (tx) => {
    const [saved] = await tx<{ id: string }[]>`
      select private.save_application_document(
        ${applicationId}, ${input.kind}, ${tx.json(edit.content as never)}, ${edit.body},
        'user', null, null, null, ${tx.json(edit.grounding as never)}, 'user_edited') as id`;
    const [doc] = await tx<DocumentRow[]>`
      select * from public.application_documents where id = ${saved!.id}`;
    return toDocument(doc!);
  });
}

async function loadApproval(tx: Tx, workspaceId: string, approvalId: string) {
  const [row] = await tx<ApprovalRow[]>`
    ${APPROVAL_SELECT(tx)} where p.id = ${approvalId} and p.workspace_id = ${workspaceId}`;
  if (!row) throw applicationError('approval_not_found');
  return row;
}

/**
 * Ask to take an external action. The database applies the campaign's automation
 * permission: ask first (default) leaves it pending; Autopilot records it as authorised.
 * Nothing is sent either way in this version.
 */
export async function requestApproval(
  sql: Sql,
  actor: UserActor,
  workspaceId: string,
  applicationId: string,
  input: RequestApprovalInput,
): Promise<ApprovalView> {
  const membership = await requireMembership(sql, actor, workspaceId);
  return call(sql, actor, async (tx) => {
    await loadApplicationRow(tx, workspaceId, applicationId);
    const [r] = await tx<{ id: string }[]>`
      select private.request_application_approval(
        ${applicationId}, ${input.actionType}, ${input.destination ?? null}) as id`;
    return toApproval(await loadApproval(tx, workspaceId, r!.id), {
      userId: actor.userId,
      role: membership.role,
    });
  });
}

export async function decideApproval(
  sql: Sql,
  actor: UserActor,
  workspaceId: string,
  approvalId: string,
  input: DecideApprovalInput,
): Promise<ApprovalView> {
  const membership = await requireMembership(sql, actor, workspaceId);
  return call(sql, actor, async (tx) => {
    await loadApproval(tx, workspaceId, approvalId);
    await tx`select private.decide_approval(${approvalId}, ${input.decision}, ${input.note ?? null})`;
    return toApproval(await loadApproval(tx, workspaceId, approvalId), {
      userId: actor.userId,
      role: membership.role,
    });
  });
}

export async function cancelApproval(
  sql: Sql,
  actor: UserActor,
  workspaceId: string,
  approvalId: string,
): Promise<ApprovalView> {
  const membership = await requireMembership(sql, actor, workspaceId);
  return call(sql, actor, async (tx) => {
    await loadApproval(tx, workspaceId, approvalId);
    await tx`select private.cancel_approval(${approvalId})`;
    return toApproval(await loadApproval(tx, workspaceId, approvalId), {
      userId: actor.userId,
      role: membership.role,
    });
  });
}

export async function setApplicationStage(
  sql: Sql,
  actor: UserActor,
  workspaceId: string,
  applicationId: string,
  input: SetApplicationStageInput,
): Promise<ApplicationSummary> {
  await requireMembership(sql, actor, workspaceId);
  return call(sql, actor, async (tx) => {
    await loadApplicationRow(tx, workspaceId, applicationId);
    await tx`select private.set_application_stage(${applicationId}, ${input.stage}, ${input.note ?? null})`;
    const row = await loadApplicationRow(tx, workspaceId, applicationId);
    return toSummary(row, await documentsFor(tx, [row.id]));
  });
}

export async function updateApplicationNotes(
  sql: Sql,
  actor: UserActor,
  workspaceId: string,
  applicationId: string,
  notes: string | null,
): Promise<void> {
  await requireMembership(sql, actor, workspaceId);
  await call(sql, actor, async (tx) => {
    await loadApplicationRow(tx, workspaceId, applicationId);
    await tx`select private.update_application_notes(${applicationId}, ${notes || null})`;
  });
}

// ---------------------------------------------------------------------------
// Follow-ups (M10)
// ---------------------------------------------------------------------------

/**
 * Schedule a follow-up email (the latest follow-up draft) for a date. It is an approval
 * (send_followup): it waits for a person unless the campaign's Autopilot covers it, and is
 * sent with the requester's Gmail at the scheduled time — never earlier.
 */
export async function scheduleFollowUp(
  sql: Sql,
  actor: UserActor,
  workspaceId: string,
  applicationId: string,
  input: ScheduleFollowUpInput,
): Promise<FollowUpView> {
  const membership = await requireMembership(sql, actor, workspaceId);
  return call(sql, actor, async (tx) => {
    await loadApplicationRow(tx, workspaceId, applicationId);
    const [r] = await tx<{ id: string }[]>`
      select private.schedule_follow_up(${applicationId}, ${input.recipient},
        ${input.scheduledFor}::timestamptz, ${input.note ?? null}) as id`;
    const [row] = await tx<FollowUpRow[]>`${FOLLOW_UP_SELECT(tx)} where f.id = ${r!.id}`;
    return toFollowUp(row!, { userId: actor.userId, role: membership.role });
  });
}

export async function cancelFollowUp(
  sql: Sql,
  actor: UserActor,
  workspaceId: string,
  followUpId: string,
): Promise<FollowUpView> {
  const membership = await requireMembership(sql, actor, workspaceId);
  return call(sql, actor, async (tx) => {
    const [found] = await tx<{ id: string }[]>`
      select id from public.follow_ups where id = ${followUpId} and workspace_id = ${workspaceId}`;
    if (!found) throw applicationError('follow_up_not_found');
    await tx`select private.cancel_follow_up(${followUpId})`;
    const [row] = await tx<FollowUpRow[]>`${FOLLOW_UP_SELECT(tx)} where f.id = ${followUpId}`;
    return toFollowUp(row!, { userId: actor.userId, role: membership.role });
  });
}
