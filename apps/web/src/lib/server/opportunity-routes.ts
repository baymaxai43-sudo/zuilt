import { z } from 'zod';
import { NotFoundError } from '@zuilt/errors';
import {
  listCampaignOpportunities,
  OPPORTUNITY_FILTERS,
  requestOpportunityDiscovery,
  setOpportunityStatus,
  setOpportunityStatusInput,
} from '@zuilt/opportunities';
import { emptyInput, requireMembership, uuidParam } from '@zuilt/workspaces';
import { createApiRoute, readJson, type ApiContext, type RouteParams } from '@/lib/api/handler';
import type { WebServices } from './services';
import { requireUser } from './session';

/**
 * M8 routes: a campaign's opportunities (with the latest discovery run and company
 * research), requesting a discovery run, and triaging an opportunity. Verified session
 * only, membership first, strict bodies, same-origin writes. Discovery requests trigger
 * external searches in the worker, so the database rate limits them (one open run per
 * campaign, 10 per member and 30 per workspace per day) and audits each request.
 */

type WsParams = { workspaceId: string };
type CampaignParams = WsParams & { campaignId: string };
type OpportunityParams = WsParams & { opportunityId: string };

const filterQuery = z.enum(OPPORTUNITY_FILTERS).default('active');

function idParam(value: string | string[] | undefined): string {
  const parsed = uuidParam.safeParse(value);
  if (!parsed.success) throw new NotFoundError();
  return parsed.data;
}

export function createOpportunityRoutes(services: WebServices) {
  const log = () => services.logger();
  const origins = () => [new URL(services.env().APP_URL).origin];
  const route = <P extends RouteParams>(
    handler: (ctx: ApiContext<P>) => Promise<{ data: unknown; status?: number }>,
  ) => createApiRoute<unknown, P>(log, handler, { allowedOrigins: origins });

  async function scope<P extends WsParams>(ctx: ApiContext<P>) {
    const { actor } = await requireUser(services.auth(ctx.cookies));
    const workspaceId = idParam(ctx.params.workspaceId);
    const sql = services.sql();
    await requireMembership(sql, actor, workspaceId);
    return { actor, sql, workspaceId };
  }

  return {
    listCampaignOpportunities: route<CampaignParams>(async (ctx) => {
      const { actor, sql, workspaceId } = await scope(ctx);
      const campaignId = idParam(ctx.params.campaignId);
      const parsed = filterQuery.safeParse(
        new URL(ctx.request.url).searchParams.get('filter') ?? undefined,
      );
      const filter = parsed.success ? parsed.data : 'active';
      return {
        data: await listCampaignOpportunities(sql, actor, workspaceId, campaignId, { filter }),
      };
    }),

    requestOpportunityDiscovery: route<CampaignParams>(async (ctx) => {
      const { actor, sql, workspaceId } = await scope(ctx);
      const campaignId = idParam(ctx.params.campaignId);
      await readJson(ctx.request, emptyInput);
      const run = await requestOpportunityDiscovery(sql, actor, workspaceId, campaignId);
      ctx.logger.info('opportunity discovery requested', {
        workspaceId,
        campaignId,
        runId: run.id,
      });
      return { status: 202, data: { run } };
    }),

    setOpportunityStatus: route<OpportunityParams>(async (ctx) => {
      const { actor, sql, workspaceId } = await scope(ctx);
      const opportunityId = idParam(ctx.params.opportunityId);
      const { status } = await readJson(ctx.request, setOpportunityStatusInput);
      return {
        data: {
          opportunity: await setOpportunityStatus(sql, actor, workspaceId, opportunityId, status),
        },
      };
    }),
  };
}
