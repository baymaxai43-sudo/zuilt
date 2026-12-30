import type { CampaignView } from '@zuilt/campaigns';
import type { Sql, UserActor } from '@zuilt/db';
import { AppError } from '@zuilt/errors';
import { getProfile, type FactView } from '@zuilt/identity';
import { requestOpportunityDiscovery, type DiscoveryOutcome } from '@zuilt/opportunities';
import { agentCall, appendMessage } from '../service';

/**
 * Campaign = chat (one-flow upgrade, phase 3). A chat holds at most one campaign: the
 * assistant creates it from what the member says, links it to the chat, runs it and reports
 * back in the same thread. These helpers are shared by the assistant's tools and the worker.
 */

/** Where the member is, from their CV/profile: contact location, then preferred location, then current job. */
export function cvLocation(
  facts: Pick<FactView, 'category' | 'value' | 'rejected'>[],
): string | null {
  const live = facts.filter((f) => !f.rejected);
  const text = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, 200) : null);
  for (const f of live) {
    if (f.category === 'contact' && f.value.kind === 'location') {
      const t = text(f.value.value);
      if (t) return t;
    }
  }
  for (const f of live) {
    if (f.category === 'employment_preference' && f.value.kind === 'location') {
      const t = text(f.value.value);
      if (t) return t;
    }
  }
  for (const f of live) {
    if (f.category === 'experience' && f.value.current === true) {
      const t = text(f.value.location);
      if (t) return t;
    }
  }
  return null;
}

export type SearchLocation =
  | { kind: 'remote'; location: null }
  | { kind: 'chat' | 'cv'; location: string }
  | { kind: 'unknown'; location: null };

/** True when the campaign asks only for remote work (no city needed). */
export function remoteOnly(c: Pick<CampaignView, 'workArrangements' | 'targetLocation'>): boolean {
  if (c.workArrangements.length === 1 && c.workArrangements[0] === 'remote') return true;
  return /^\s*(remote|anywhere|worldwide)\s*$/i.test(c.targetLocation ?? '');
}

/**
 * The location rule: what the member said in the chat (the campaign's target location) wins,
 * otherwise the CV's city; remote-only searches need no city; otherwise ask once.
 */
export function resolveSearchLocation(
  campaign: Pick<CampaignView, 'workArrangements' | 'targetLocation'>,
  cvCity: string | null,
): SearchLocation {
  if (campaign.targetLocation?.trim() && !remoteOnly(campaign)) {
    return { kind: 'chat', location: campaign.targetLocation.trim() };
  }
  if (remoteOnly(campaign)) return { kind: 'remote', location: null };
  if (cvCity) return { kind: 'cv', location: cvCity };
  return { kind: 'unknown', location: null };
}

export async function memberCvLocation(
  sql: Sql,
  actor: UserActor,
  workspaceId: string,
): Promise<string | null> {
  try {
    const p = await getProfile(sql, actor, workspaceId);
    return cvLocation(p.facts);
  } catch {
    return null;
  }
}

export type RunStart =
  | { status: 'started'; runId: string }
  | { status: 'already_running' }
  | { status: 'not_active' }
  | { status: 'rate_limited' };

/** Start a search run for the chat's campaign (discovery; the worker reports back in the chat). */
export async function startCampaignRun(
  sql: Sql,
  actor: UserActor,
  workspaceId: string,
  campaignId: string,
): Promise<RunStart> {
  try {
    const run = await requestOpportunityDiscovery(sql, actor, workspaceId, campaignId);
    return { status: 'started', runId: run.id };
  } catch (error) {
    const reason =
      error instanceof AppError
        ? (error.details as { reason?: string } | undefined)?.reason
        : undefined;
    if (reason === 'discovery_in_progress') return { status: 'already_running' };
    if (reason === 'campaign_not_active') return { status: 'not_active' };
    if (reason === 'discovery_rate_limited' || reason === 'workspace_discovery_rate_limited') {
      return { status: 'rate_limited' };
    }
    throw error;
  }
}

/** Plain words for a finished search run, for the chat (pure). */
export function discoveryReport(
  outcome: Pick<DiscoveryOutcome, 'status' | 'reason' | 'counts' | 'top'>,
): string {
  if (outcome.status === 'not_configured') {
    return 'I couldn’t search yet: job search isn’t set up on this ZUILT server. Nothing was searched or changed.';
  }
  if (outcome.status === 'failed') {
    return 'The search didn’t go through this time (the search service didn’t answer). I’ll try again on the next run.';
  }
  const n = outcome.counts.new;
  if (n === 0) {
    return outcome.counts.duplicates > 0
      ? 'Searched again: nothing new since the last run.'
      : 'Searched: no openings matched yet. Want me to widen the search (another title, city or remote)?';
  }
  const best = outcome.top
    .slice(0, 3)
    .map((t) => `${t.title}${t.company ? ` at ${t.company}` : ''}`);
  return `Found ${n} new opening${n === 1 ? '' : 's'}.${best.length ? ` Best matches: ${best.join('; ')}.` : ''}`;
}

/** The chat linked to a campaign, if its owner is this member. */
export async function campaignConversation(
  sql: Sql,
  actor: UserActor,
  campaignId: string,
): Promise<string | null> {
  const [row] = await agentCall(
    sql,
    actor,
    (tx) => tx<{ id: string }[]>`
      select id from public.agent_conversations
      where campaign_id = ${campaignId} and owner_id = ${actor.userId}
      order by created_at desc limit 1`,
  );
  return row?.id ?? null;
}

/** Post a short report from background work into the campaign's chat (no-op without one). */
export async function reportToCampaignChat(
  sql: Sql,
  actor: UserActor,
  campaignId: string,
  content: string,
  payload: Record<string, unknown> = {},
): Promise<string | null> {
  const conversationId = await campaignConversation(sql, actor, campaignId);
  if (!conversationId) return null;
  return agentCall(sql, actor, (tx) =>
    appendMessage(tx, conversationId, {
      role: 'assistant',
      kind: 'notice',
      generatedBy: 'system',
      content: content.slice(0, 2000),
      payload: { report: true, ...payload },
    }),
  );
}
