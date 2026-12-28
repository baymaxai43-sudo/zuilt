import type { AiProvider } from '@zuilt/ai';
import {
  createApplication,
  generateApplicationDocument,
  isPreparing,
  listApplications,
  listApprovals,
  type DocumentKind,
} from '@zuilt/applications';
import { listCampaignOpportunities } from '@zuilt/opportunities';
import { AppError } from '@zuilt/errors';
import type { SpecialistInput, SpecialistResult, SpecialistRunner } from './specialist-runners';

/**
 * M9 specialists. They run in the worker as the member who asked, inside the
 * conversation's campaign, and use exactly the services the Applications page uses: the
 * same grounding, the same AI rate limits and usage ledger, the same audit trail. They
 * only prepare drafts — never request, grant or execute an approval, and never act
 * outside ZUILT.
 */

/** At most this many applications are prepared per request (each takes AI calls). */
export const APPLICATION_SPECIALIST_LIMIT = 2;
export const COMMUNICATION_SPECIALIST_LIMIT = 2;

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const clip = (value: string, max: number) =>
  value.length > max ? `${value.slice(0, max - 1)}…` : value;

const NEEDS_CAMPAIGN = (what: string): SpecialistResult => ({
  summary: `${what} works inside a campaign. Ask from a campaign’s conversation so ZUILT knows which openings and preferences to use.`,
  output: { scope: 'workspace', status: 'needs_campaign' },
});

const reasonOf = (error: unknown): string => {
  if (error instanceof AppError) {
    return ((error.details as { reason?: string } | undefined)?.reason ?? error.code).toLowerCase();
  }
  return 'internal_error';
};

/** Reasons that stop the whole run (no point trying the next item). */
const STOP_REASONS = new Set([
  'ai_not_configured',
  'profile_incomplete',
  'application_ai_rate_limited',
  'workspace_application_ai_rate_limited',
  'campaign_archived',
]);

const REASON_COPY: Record<string, string> = {
  ai_not_configured: 'AI drafting is not configured on this deployment yet',
  profile_incomplete:
    'there is no information you provided or verified that this campaign can use yet, so nothing could be written without inventing it',
  application_ai_rate_limited: 'the daily draft limit was reached',
  workspace_application_ai_rate_limited: 'the workspace’s daily draft limit was reached',
  ungrounded_output: 'the AI draft could not be traced to your information and was discarded',
  campaign_archived: 'the campaign is archived',
};

async function draft(
  input: SpecialistInput,
  ai: AiProvider,
  applicationId: string,
  kind: DocumentKind,
): Promise<{ kind: DocumentKind; status: string; version?: number; removed?: number }> {
  try {
    const doc = await generateApplicationDocument(
      input.sql,
      input.actor,
      ai,
      input.workspaceId,
      applicationId,
      kind === 'outreach_message' ? { kind, channel: 'email' } : { kind },
    );
    return {
      kind,
      status: doc.groundingStatus,
      version: doc.version,
      removed: doc.grounding.removed.length,
    };
  } catch (error) {
    return { kind, status: reasonOf(error) };
  }
}

/** Application: prepares applications for the campaign's best shortlisted openings. */
export function createApplicationSpecialist(ai: AiProvider | null): SpecialistRunner {
  return async (input) => {
    if (!input.campaignId) return NEEDS_CAMPAIGN('Preparing applications');
    const [{ opportunities }, existing] = await Promise.all([
      listCampaignOpportunities(input.sql, input.actor, input.workspaceId, input.campaignId, {
        filter: 'active',
      }),
      listApplications(input.sql, input.actor, input.workspaceId, {
        campaignId: input.campaignId,
        filter: 'all',
      }),
    ]);
    const taken = new Set(existing.map((a) => a.opportunity.id));
    const candidates = opportunities
      .filter((o) => o.status === 'shortlisted' && !taken.has(o.id))
      .slice(0, APPLICATION_SPECIALIST_LIMIT);
    if (candidates.length === 0) {
      return {
        summary:
          opportunities.length === 0
            ? 'There are no opportunities in this campaign yet. Find opportunities first, then shortlist the ones you want to apply for.'
            : 'No shortlisted opportunity is waiting for an application. Shortlist the openings you want, then ask again.',
        output: { scope: 'campaign', prepared: [] },
      };
    }
    const prepared: {
      applicationId: string;
      title: string;
      drafts: Awaited<ReturnType<typeof draft>>[];
    }[] = [];
    let stopped: string | null = null;
    for (const o of candidates) {
      let applicationId: string;
      try {
        applicationId = (
          await createApplication(input.sql, input.actor, input.workspaceId, input.campaignId, {
            opportunityId: o.id,
          })
        ).id;
      } catch (error) {
        stopped = reasonOf(error);
        break;
      }
      const drafts: Awaited<ReturnType<typeof draft>>[] = [];
      if (ai?.isConfigured() && !stopped) {
        for (const kind of ['cv_tailoring', 'cover_letter'] as const) {
          const r = await draft(input, ai, applicationId, kind);
          drafts.push(r);
          if (STOP_REASONS.has(r.status)) {
            stopped = r.status;
            break;
          }
        }
      }
      prepared.push({ applicationId, title: o.title, drafts });
      if (stopped) break;
    }
    const written = prepared.flatMap((p) => p.drafts).filter((d) => d.version !== undefined).length;
    const parts = [
      `Prepared ${plural(prepared.length, 'application')} (${prepared
        .map((p) => `“${clip(p.title, 60)}”`)
        .join(', ')}) with ${plural(written, 'draft')}.`,
    ];
    if (!ai?.isConfigured())
      parts.push('AI drafting is not configured, so no drafts were written.');
    else if (stopped)
      parts.push(`Stopped early: ${REASON_COPY[stopped] ?? stopped.replace(/_/g, ' ')}.`);
    parts.push('Nothing was sent: review the drafts and approvals in Applications.');
    return {
      summary: clip(parts.join(' '), 500),
      output: { scope: 'campaign', prepared, stopped },
    };
  };
}

/** Communication: drafts outreach messages for applications still being prepared. */
export function createCommunicationSpecialist(ai: AiProvider | null): SpecialistRunner {
  return async (input) => {
    if (!input.campaignId) return NEEDS_CAMPAIGN('Drafting messages');
    const [applications, approvals] = await Promise.all([
      listApplications(input.sql, input.actor, input.workspaceId, {
        campaignId: input.campaignId,
        filter: 'active',
      }),
      listApprovals(input.sql, input.actor, input.workspaceId, { filter: 'pending' }),
    ]);
    const pendingHere = approvals.filter((a) => a.campaignId === input.campaignId).length;
    const targets = applications
      .filter(
        (a) => isPreparing(a.stage) && !a.documents.some((d) => d.kind === 'outreach_message'),
      )
      .slice(0, COMMUNICATION_SPECIALIST_LIMIT);
    const pendingLine = pendingHere
      ? ` ${plural(pendingHere, 'approval')} in this campaign ${pendingHere === 1 ? 'is' : 'are'} waiting for you.`
      : '';
    if (targets.length === 0) {
      return {
        summary: clip(
          `${applications.length === 0 ? 'There are no applications in this campaign yet, so there is nothing to write about.' : 'Every application being prepared already has an outreach message.'}${pendingLine}`,
          500,
        ),
        output: { scope: 'campaign', drafted: [], pendingApprovals: pendingHere },
      };
    }
    if (!ai?.isConfigured()) {
      return {
        summary: clip(
          `AI drafting is not configured on this deployment yet, so no messages were written.${pendingLine}`,
          500,
        ),
        output: {
          scope: 'campaign',
          drafted: [],
          pendingApprovals: pendingHere,
          status: 'not_configured',
        },
      };
    }
    const drafted: { applicationId: string; title: string; status: string }[] = [];
    for (const a of targets) {
      const r = await draft(input, ai, a.id, 'outreach_message');
      drafted.push({ applicationId: a.id, title: a.opportunity.title, status: r.status });
      if (STOP_REASONS.has(r.status)) break;
    }
    const ok = drafted.filter((d) => d.status === 'grounded' || d.status === 'needs_review').length;
    const failed = drafted.find((d) => d.status !== 'grounded' && d.status !== 'needs_review');
    return {
      summary: clip(
        `Drafted ${plural(ok, 'outreach message')}${failed ? ` (${REASON_COPY[failed.status] ?? failed.status.replace(/_/g, ' ')} for one)` : ''}. Nothing was sent; add the recipient and ask for approval in Applications.${pendingLine}`,
        500,
      ),
      output: { scope: 'campaign', drafted, pendingApprovals: pendingHere },
    };
  };
}
