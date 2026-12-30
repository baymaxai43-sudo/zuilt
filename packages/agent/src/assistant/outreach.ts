import { z } from 'zod';
import type { AiProvider } from '@zuilt/ai';
import {
  createApplication,
  generateApplicationDocument,
  requestApproval,
} from '@zuilt/applications';
import { getCampaign, type CampaignView } from '@zuilt/campaigns';
import type { Sql, UserActor } from '@zuilt/db';
import type { Logger } from '@zuilt/logger';
import { requireMembership } from '@zuilt/workspaces';
import {
  companyKey,
  TARGET_KIND_COPY,
  type DiscoveryOutcome,
  type TargetKind,
} from '@zuilt/opportunities';
import { agentCall } from '../service';
import { campaignConversation, discoveryReport, reportToCampaignChat } from './chat-campaign';
import { toolFailureReason } from './tools';

/**
 * Find and email (one-flow upgrade, phase 4). After a search run, for the chat's campaign:
 *
 *   targets with a public contact email, best fit first (jobs and gigs by match score, local
 *   businesses after them) → skip companies and addresses this workspace already emailed →
 *   start the application → a grounded outreach email (M9 draft: every claim checked against
 *   the member's CV/profile; the company page text is the opening's description) →
 *     - Gmail connected: request approval to send it (M9). On an Autopilot campaign the
 *       database authorises it and the M10 queue sends it from the member's Gmail at most once;
 *       otherwise it waits for the member's approval in the chat.
 *     - Gmail not connected: stop at the draft and ask the member to connect Gmail.
 *
 * Guardrails live in the database (they hold whatever asks): the workspace's daily email cap
 * (default 20), one email per company, never the same address twice. The opt-out line is added
 * by the sender. Every run is audited ('campaign.outreach_run') on top of the per-email audit.
 */

export interface OutreachDeps {
  sql: Sql;
  actor: UserActor;
  ai: AiProvider;
  /** Whether this server can send with Gmail at all (the Gmail variables are set). */
  gmailConfigured: boolean;
  logger?: Logger;
  sleep?: (ms: number) => Promise<void>;
  signal?: AbortSignal;
}

export const OUTREACH_LIMITS = {
  /** Drafts written per run when nothing can be sent (Gmail not connected). */
  draftsWithoutGmail: 10,
  /** Candidates looked at per run. */
  candidates: 100,
  /** Waits when the drafting rate limit (per minute) is hit. */
  rateLimitWaitMs: 13_000,
  rateLimitRetries: 6,
} as const;

export type OutreachItemStatus = 'queued' | 'awaiting_approval' | 'drafted' | 'skipped';

export interface OutreachItem {
  opportunityId: string;
  applicationId: string | null;
  approvalId: string | null;
  documentId: string | null;
  title: string;
  company: string | null;
  kind: TargetKind;
  to: string;
  status: OutreachItemStatus;
  reason: string | null;
}

export type OutreachStatus =
  'done' | 'paused' | 'not_configured' | 'cap_reached' | 'nothing_to_do' | 'stopped';

export interface OutreachOutcome {
  status: OutreachStatus;
  reason: string | null;
  gmailConnected: boolean;
  dailyCap: number;
  usedToday: number;
  items: OutreachItem[];
}

type Counts = Record<TargetKind, number>;
const zero = (): Counts => ({ job: 0, gig: 0, business: 0 });

export function countByKind(items: OutreachItem[], status: OutreachItemStatus): Counts {
  const c = zero();
  for (const i of items) if (i.status === status) c[i.kind] += 1;
  return c;
}

/** "5 roles, 1 gig and 3 local businesses" (pure). */
export function kindPhrase(c: Counts): string {
  const parts = (Object.keys(c) as TargetKind[])
    .filter((k) => c[k] > 0)
    .map((k) => `${c[k]} ${c[k] === 1 ? TARGET_KIND_COPY[k].one : TARGET_KIND_COPY[k].many}`);
  if (parts.length <= 1) return parts.join('');
  return `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}`;
}

const total = (c: Counts) => c.job + c.gig + c.business;

/** What the run did, in plain words for the chat (pure). */
export function outreachReport(o: OutreachOutcome): string {
  if (o.status === 'paused') return 'This search is paused, so no emails were written or sent.';
  if (o.status === 'not_configured') {
    return 'I can’t write emails yet: writing isn’t set up on this ZUILT server. Nothing was sent.';
  }
  const queued = countByKind(o.items, 'queued');
  const waiting = countByKind(o.items, 'awaiting_approval');
  const drafted = countByKind(o.items, 'drafted');
  const lines: string[] = [];
  if (total(queued) > 0) {
    lines.push(
      `Sending ${total(queued)} email${total(queued) === 1 ? '' : 's'} from your Gmail now: ${kindPhrase(queued)}.`,
    );
  }
  if (total(waiting) > 0) {
    lines.push(
      `${total(waiting)} email${total(waiting) === 1 ? ' is' : 's are'} ready for your approval (${kindPhrase(waiting)}): approve or edit each one below — nothing is sent until you approve.`,
    );
  }
  if (total(drafted) > 0) {
    lines.push(
      `I drafted ${total(drafted)} email${total(drafted) === 1 ? '' : 's'} (${kindPhrase(drafted)}). Connect Gmail in Settings → Integrations and I’ll send them from your address.`,
    );
  }
  if (
    o.status === 'cap_reached' ||
    (total(queued) + total(waiting) === 0 && o.usedToday >= o.dailyCap)
  ) {
    lines.push(`Today’s limit of ${o.dailyCap} emails is reached; I’ll continue tomorrow.`);
  }
  if (lines.length === 0) {
    return o.status === 'stopped'
      ? 'I couldn’t write emails this time (the writing limit was reached). I’ll try again on the next run.'
      : 'No new companies with a public contact email this time.';
  }
  if (total(queued) + total(waiting) > 0) {
    lines.push('One email per company, never the same person twice, each with an opt-out line.');
  }
  if (o.status === 'stopped' && o.reason) {
    lines.push(
      'I stopped early (the writing limit was reached) and will pick up the rest next run.',
    );
  }
  return lines.join(' ');
}

interface CandidateRow {
  id: string;
  title: string;
  company: string | null;
  target_kind: TargetKind;
  contact_email: string;
  match_score: number | null;
  application_id: string | null;
  stage: string | null;
  has_email: boolean;
  draft_id: string | null;
}

/** Best fit first: jobs and gigs by match score, then local businesses (pure). */
export function rankCandidates<T extends { target_kind: TargetKind; match_score: number | null }>(
  rows: T[],
): T[] {
  const score = (r: T) => (r.target_kind === 'business' ? -1 : 0) * 1000 + (r.match_score ?? 0);
  return [...rows].sort((a, b) => score(b) - score(a));
}

function guidance(kind: TargetKind, campaign: CampaignView): string {
  const role = campaign.targetRole;
  if (kind === 'business') {
    return `A short, warm cold email to this local business, which has not advertised a role: introduce the member as a ${role}, say in one or two concrete lines how they could help this business (use only what their profile shows), and ask for a short call. Under 150 words. Start with a line "Subject: ..." with a specific subject.`;
  }
  if (kind === 'gig') {
    return `A short email offering the member for this freelance/contract work as a ${role}: two or three concrete, relevant points from their profile and a clear next step. Under 150 words. Start with a line "Subject: ..." with a specific subject.`;
  }
  return `A short application email for this advertised ${role} role: why the member fits (two or three concrete points from their profile that match the listing) and a clear next step; say the CV is available on request. Under 170 words. Start with a line "Subject: ..." naming the role.`;
}

const reasonOf = (error: unknown) => toolFailureReason(error);

export async function runCampaignOutreach(
  deps: OutreachDeps,
  workspaceId: string,
  campaignId: string,
): Promise<OutreachOutcome> {
  const { sql, actor } = deps;
  const sleep = deps.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const campaign = await getCampaign(sql, actor, workspaceId, campaignId);

  const state = await agentCall(sql, actor, async (tx) => {
    const [ws] = await tx<{ daily_email_cap: number }[]>`
      select daily_email_cap from public.workspaces where id = ${workspaceId}`;
    const [conn] = await tx<{ status: string }[]>`
      select status from public.integration_connections
      where workspace_id = ${workspaceId} and user_id = ${actor.userId} and provider = 'gmail'`;
    const [used] = await tx<{ n: number }[]>`
      select count(distinct p.application_id)::int as n from public.approvals p
      where p.workspace_id = ${workspaceId} and p.created_at > now() - interval '24 hours'
        and p.status not in ('rejected', 'cancelled', 'superseded')
        and (p.action_type in ('send_email', 'send_followup')
             or (p.action_type = 'submit_application' and p.destination like '%@%'))`;
    const contacted = await tx<{ destination: string; company: string | null }[]>`
      select lower(p.destination) as destination, o.company
      from public.approvals p
      join public.applications a on a.id = p.application_id
      join public.opportunities o on o.id = a.opportunity_id
      where p.workspace_id = ${workspaceId} and p.status in ('pending', 'approved')
        and p.action_type in ('send_email', 'submit_application')`;
    const rows = await tx<CandidateRow[]>`
      select o.id, o.title, o.company, o.target_kind, o.contact_email, o.match_score,
             a.id as application_id, a.stage,
             coalesce((select true from public.approvals p
                       where p.application_id = a.id
                         and p.action_type in ('send_email', 'submit_application')
                         and p.status in ('pending', 'approved') limit 1), false) as has_email,
             (select d.id from public.application_documents d
              where d.application_id = a.id and d.kind = 'outreach_message'
              order by d.version desc limit 1) as draft_id
      from public.opportunities o
      left join public.applications a on a.opportunity_id = o.id
      where o.campaign_id = ${campaignId} and o.contact_email is not null
        and o.status <> 'dismissed'
      order by o.match_score desc nulls last, o.discovered_at desc
      limit ${OUTREACH_LIMITS.candidates}`;
    return {
      cap: ws?.daily_email_cap ?? 20,
      gmail: conn?.status === 'connected',
      used: used?.n ?? 0,
      contacted,
      rows,
    };
  });

  const gmailConnected = deps.gmailConfigured && state.gmail;
  const base = {
    gmailConnected,
    dailyCap: state.cap,
    usedToday: state.used,
  };
  if (campaign.status !== 'active') return { ...base, status: 'paused', reason: null, items: [] };
  if (!deps.ai.isConfigured()) {
    return { ...base, status: 'not_configured', reason: 'ai_not_configured', items: [] };
  }

  const usedAddresses = new Set(state.contacted.map((c) => c.destination));
  const usedCompanies = new Set(
    state.contacted.map((c) => (c.company ? companyKey(c.company) : null)).filter(Boolean),
  );
  let budget = gmailConnected
    ? Math.max(state.cap - state.used, 0)
    : OUTREACH_LIMITS.draftsWithoutGmail;
  const items: OutreachItem[] = [];
  let status: OutreachStatus = 'done';
  let stopReason: string | null = null;

  const candidates = rankCandidates(
    state.rows.filter(
      (r) =>
        !r.has_email &&
        !['withdrawn', 'hired', 'not_selected', 'applied', 'interviewing', 'offer'].includes(
          r.stage ?? '',
        ),
    ),
  );
  if (candidates.length === 0) {
    return { ...base, status: 'nothing_to_do', reason: null, items };
  }
  if (budget === 0) {
    return { ...base, status: 'cap_reached', reason: 'daily_email_cap_reached', items };
  }

  for (const c of candidates) {
    if (budget <= 0) break;
    deps.signal?.throwIfAborted();
    const to = c.contact_email.toLowerCase();
    const key = c.company ? companyKey(c.company) : null;
    const item: OutreachItem = {
      opportunityId: c.id,
      applicationId: c.application_id,
      approvalId: null,
      documentId: c.draft_id,
      title: c.title,
      company: c.company,
      kind: c.target_kind,
      to,
      status: 'skipped',
      reason: null,
    };
    if (usedAddresses.has(to) || (key && usedCompanies.has(key))) {
      continue; // already contacted from this workspace: never again
    }
    if (!gmailConnected && c.draft_id) {
      continue; // drafted on an earlier run; it is sent once Gmail is connected
    }
    try {
      if (!item.applicationId) {
        const app = await createApplication(sql, actor, workspaceId, campaignId, {
          opportunityId: c.id,
          cvId: null,
        });
        item.applicationId = app.id;
      }
      if (!item.documentId) {
        let doc = null;
        for (let attempt = 0; !doc; attempt++) {
          try {
            doc = await generateApplicationDocument(
              sql,
              actor,
              deps.ai,
              workspaceId,
              item.applicationId,
              {
                kind: 'outreach_message',
                channel: 'email',
                instructions: guidance(c.target_kind, campaign),
              },
            );
          } catch (error) {
            const reason = reasonOf(error);
            if (
              (reason === 'application_ai_rate_limited' || reason === 'application_ai_busy') &&
              attempt < OUTREACH_LIMITS.rateLimitRetries
            ) {
              await sleep(OUTREACH_LIMITS.rateLimitWaitMs);
              continue;
            }
            throw error;
          }
        }
        item.documentId = doc.id;
      }
      if (!gmailConnected) {
        item.status = 'drafted';
      } else {
        const approval = await requestApproval(sql, actor, workspaceId, item.applicationId, {
          actionType: 'send_email',
          destination: to,
        });
        item.approvalId = approval.id;
        item.status = approval.status === 'approved' ? 'queued' : 'awaiting_approval';
      }
      usedAddresses.add(to);
      if (key) usedCompanies.add(key);
      budget -= 1;
    } catch (error) {
      const reason = reasonOf(error);
      item.reason = reason;
      deps.logger?.warn('outreach target skipped', { opportunityId: c.id, reason });
      if (reason === 'daily_email_cap_reached') {
        status = 'cap_reached';
        stopReason = reason;
        items.push(item);
        break;
      }
      if (
        reason === 'application_ai_rate_limited' ||
        reason === 'workspace_application_ai_rate_limited' ||
        reason === 'ai_not_configured' ||
        reason === 'campaign_not_active'
      ) {
        status = 'stopped';
        stopReason = reason;
        items.push(item);
        break;
      }
    }
    items.push(item);
  }

  const outcome: OutreachOutcome = { ...base, status, reason: stopReason, items };
  const summary = {
    status,
    reason: stopReason,
    gmailConnected,
    dailyCap: state.cap,
    queued: countByKind(items, 'queued'),
    awaitingApproval: countByKind(items, 'awaiting_approval'),
    drafted: countByKind(items, 'drafted'),
    skipped: items.filter((i) => i.status === 'skipped').length,
  };
  await agentCall(
    sql,
    actor,
    (tx) => tx`select private.record_outreach_run(${campaignId}, ${tx.json(summary as never)})`,
  ).catch((error: unknown) => deps.logger?.warn('outreach audit failed', { err: error }));
  return outcome;
}

/** Today's emails for a workspace, as the assistant reports them ("Sent 8 emails today: …"). */
export interface OutreachStatusView {
  dailyCap: number;
  gmailConnected: boolean;
  last24h: {
    sent: Counts;
    sending: Counts;
    waitingForGmail: Counts;
    awaitingApproval: Counts;
    failed: number;
  };
}

export async function getOutreachStatus(
  sql: Sql,
  actor: UserActor,
  workspaceId: string,
  campaignId: string | null,
  gmailConfigured = true,
): Promise<OutreachStatusView> {
  return agentCall(sql, actor, async (tx) => {
    const [ws] = await tx<{ daily_email_cap: number }[]>`
      select daily_email_cap from public.workspaces where id = ${workspaceId}`;
    const [conn] = await tx<{ status: string }[]>`
      select status from public.integration_connections
      where workspace_id = ${workspaceId} and user_id = ${actor.userId} and provider = 'gmail'`;
    const rows = await tx<{ kind: TargetKind; approval: string; execution: string | null }[]>`
      select o.target_kind as kind, p.status as approval, e.status as execution
      from public.approvals p
      join public.applications a on a.id = p.application_id
      join public.opportunities o on o.id = a.opportunity_id
      left join public.approval_executions e on e.approval_id = p.id
      where p.workspace_id = ${workspaceId} and p.action_type = 'send_email'
        and p.created_at > now() - interval '24 hours'
        and p.status in ('pending', 'approved')
        and (${campaignId}::uuid is null or p.campaign_id = ${campaignId})`;
    const out = {
      sent: zero(),
      sending: zero(),
      waitingForGmail: zero(),
      awaitingApproval: zero(),
      failed: 0,
    };
    for (const r of rows) {
      if (r.approval === 'pending') out.awaitingApproval[r.kind] += 1;
      else if (r.execution === 'sent') out.sent[r.kind] += 1;
      else if (r.execution === 'waiting_for_connection') out.waitingForGmail[r.kind] += 1;
      else if (
        r.execution === 'failed' ||
        r.execution === 'outcome_unknown' ||
        r.execution === 'skipped'
      )
        out.failed += 1;
      else out.sending[r.kind] += 1;
    }
    return {
      dailyCap: ws?.daily_email_cap ?? 20,
      gmailConnected: gmailConfigured && conn?.status === 'connected',
      last24h: out,
    };
  });
}

/** "Sent 8 emails today: 5 roles and 3 local businesses." (pure) */
export function sentTodayLine(s: OutreachStatusView): string {
  const sent = total(s.last24h.sent);
  const head = sent
    ? `Sent ${sent} email${sent === 1 ? '' : 's'} today: ${kindPhrase(s.last24h.sent)}.`
    : 'No emails sent today yet.';
  const extra: string[] = [];
  if (total(s.last24h.sending)) extra.push(`${total(s.last24h.sending)} sending now`);
  if (total(s.last24h.awaitingApproval))
    extra.push(`${total(s.last24h.awaitingApproval)} waiting for your approval`);
  if (total(s.last24h.waitingForGmail))
    extra.push(`${total(s.last24h.waitingForGmail)} waiting for Gmail to be connected`);
  if (s.last24h.failed) extra.push(`${s.last24h.failed} not sent`);
  return extra.length ? `${head} ${extra.join(', ')}.` : head;
}

// ---------------------------------------------------------------------------
// Workspace Settings → Outreach (daily email cap)
// ---------------------------------------------------------------------------

export interface OutreachSettings {
  dailyEmailCap: number;
  /** Only owners change the cap. */
  canEditCap: boolean;
  /**
   * Phase 5: Autopilot is the default; with manual approval on, every email waits for the
   * member's Approve in the chat. Owners and admins change it (audited).
   */
  manualApproval: boolean;
  canEditManualApproval: boolean;
}

export const outreachSettingsInput = z
  .object({
    dailyEmailCap: z
      .number({ error: 'Enter a number from 1 to 100' })
      .int('Enter a whole number')
      .min(1, 'At least 1 a day')
      .max(100, 'At most 100 a day')
      .optional(),
    manualApproval: z.boolean().optional(),
  })
  .strict();
export type OutreachSettingsInput = z.output<typeof outreachSettingsInput>;

export async function getOutreachSettings(
  sql: Sql,
  actor: UserActor,
  workspaceId: string,
): Promise<OutreachSettings> {
  const m = await requireMembership(sql, actor, workspaceId);
  const [ws] = await agentCall(
    sql,
    actor,
    (tx) => tx<{ daily_email_cap: number; manual_approval: boolean }[]>`
      select daily_email_cap, manual_approval from public.workspaces where id = ${workspaceId}`,
  );
  return {
    dailyEmailCap: ws?.daily_email_cap ?? 20,
    canEditCap: m.role === 'owner',
    manualApproval: ws?.manual_approval === true,
    canEditManualApproval: m.role === 'owner' || m.role === 'admin',
  };
}

export async function updateOutreachSettings(
  sql: Sql,
  actor: UserActor,
  workspaceId: string,
  input: OutreachSettingsInput,
): Promise<OutreachSettings> {
  await requireMembership(sql, actor, workspaceId);
  if (input.dailyEmailCap !== undefined) {
    await agentCall(
      sql,
      actor,
      (tx) => tx`select private.set_workspace_email_cap(${workspaceId}, ${input.dailyEmailCap!})`,
    );
  }
  if (input.manualApproval !== undefined) {
    await agentCall(
      sql,
      actor,
      (tx) =>
        tx`select private.set_workspace_manual_approval(${workspaceId}, ${input.manualApproval!})`,
    );
  }
  return getOutreachSettings(sql, actor, workspaceId);
}

// ---------------------------------------------------------------------------
// After a search run (worker): find and email, then one report in the chat
// ---------------------------------------------------------------------------

export interface AfterSearchInput {
  actor: UserActor;
  workspaceId: string;
  campaignId: string;
  outcome: DiscoveryOutcome;
}

/**
 * The discovery job's `onFinished` hook for chat campaigns: runs find-and-email for the
 * campaign (only when it belongs to a chat of this member) and posts one report in that chat.
 */
export async function afterCampaignSearch(
  deps: Omit<OutreachDeps, 'actor'>,
  input: AfterSearchInput,
): Promise<{ reported: boolean; outreach: OutreachOutcome | null }> {
  const { actor, workspaceId, campaignId, outcome } = input;
  const conversationId = await campaignConversation(deps.sql, actor, campaignId);
  if (!conversationId) return { reported: false, outreach: null };
  let outreach: OutreachOutcome | null = null;
  if (outcome.status === 'completed') {
    try {
      outreach = await runCampaignOutreach({ ...deps, actor }, workspaceId, campaignId);
    } catch (error) {
      deps.logger?.warn('outreach run failed', { campaignId, err: error });
    }
  }
  const text = [discoveryReport(outcome), outreach ? outreachReport(outreach) : null]
    .filter(Boolean)
    .join('\n\n');
  await reportToCampaignChat(deps.sql, actor, campaignId, text, {
    discovery: { runId: outcome.runId, status: outcome.status, new: outcome.counts.new },
    ...(outreach
      ? {
          outreach: {
            status: outreach.status,
            gmailConnected: outreach.gmailConnected,
            items: outreach.items
              .filter((i) => i.status !== 'skipped')
              .slice(0, 25)
              .map((i) => ({
                applicationId: i.applicationId,
                approvalId: i.approvalId,
                documentId: i.documentId,
                title: i.title,
                company: i.company,
                kind: i.kind,
                to: i.to,
                status: i.status,
              })),
          },
        }
      : {}),
  });
  return { reported: true, outreach };
}

/** Worker: queue today's search for chat campaigns that have not run for 20 hours. */
export async function scheduleDueCampaignRuns(sql: Sql, limit = 50): Promise<number> {
  const [row] = await sql<{ n: number }[]>`select private.request_due_campaign_runs(${limit}) as n`;
  return row?.n ?? 0;
}
