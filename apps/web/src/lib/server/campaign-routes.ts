import { NotFoundError } from '@zuilt/errors';
import {
  addCampaignContext,
  addCampaignFact,
  addContextInput,
  automationInput,
  campaignListQuery,
  campaignStatusInput,
  createCampaign,
  createCampaignInput,
  deleteCampaign,
  confirmCampaignContext,
  deleteCampaignContext,
  deleteCampaignFact,
  deleteCampaignInput,
  editCampaignFact,
  getCampaignContext,
  listCampaigns,
  promoteCampaignFact,
  setCampaignAutomation,
  setCampaignCvs,
  setCampaignCvsInput,
  setCampaignStatus,
  updateCampaign,
  updateCampaignContext,
  updateCampaignInput,
  updateContextInput,
} from '@zuilt/campaigns';
import { addFactInput, editFactInput } from '@zuilt/identity';
import { emptyInput, requireMembership, uuidParam } from '@zuilt/workspaces';
import { createApiRoute, readJson, type ApiContext, type RouteParams } from '@/lib/api/handler';
import type { WebServices } from './services';
import { requireUser } from './session';

/**
 * M5 routes: campaigns, their CV selection, automation permission, context records and
 * campaign-scoped facts. Same rules as every other route: verified session only,
 * membership checked first (non-member → 404, wrong role → 403), strict JSON bodies,
 * same-origin writes; the database re-checks everything and writes the audit log.
 */

type WsParams = { workspaceId: string };
type CampaignParams = WsParams & { campaignId: string };

function idParam(value: string | string[] | undefined): string {
  const parsed = uuidParam.safeParse(value);
  if (!parsed.success) throw new NotFoundError();
  return parsed.data;
}

export function createCampaignRoutes(services: WebServices) {
  const log = () => services.logger();
  const origins = () => [new URL(services.env().APP_URL).origin];
  const route = <P extends RouteParams>(
    handler: (ctx: ApiContext<P>) => Promise<{ data: unknown; status?: number }>,
  ) => createApiRoute<unknown, P>(log, handler, { allowedOrigins: origins });

  async function scope<P extends WsParams>(ctx: ApiContext<P>) {
    const { actor } = await requireUser(services.auth(ctx.cookies));
    const workspaceId = idParam(ctx.params.workspaceId);
    const sql = services.sql();
    const membership = await requireMembership(sql, actor, workspaceId);
    return { actor, sql, workspaceId, membership };
  }

  async function campaignScope(ctx: ApiContext<CampaignParams>) {
    const s = await scope(ctx);
    return { ...s, campaignId: idParam(ctx.params.campaignId) };
  }

  /** The campaign page's full read: campaign, its context and facts, and reusable identity data. */
  async function detail(s: Awaited<ReturnType<typeof campaignScope>>) {
    const bundle = await getCampaignContext(s.sql, s.actor, s.workspaceId, s.campaignId);
    return {
      campaign: bundle.campaign,
      context: bundle.context,
      facts: bundle.campaignFacts,
      available: {
        identityFacts: bundle.identityFacts,
        portfolioProjects: bundle.portfolioProjects,
      },
    };
  }

  return {
    listCampaigns: route<WsParams>(async (ctx) => {
      const { actor, sql, workspaceId, membership } = await scope(ctx);
      const filter = campaignListQuery.parse(
        new URL(ctx.request.url).searchParams.get('filter') ?? undefined,
      );
      return {
        data: {
          campaigns: await listCampaigns(sql, actor, workspaceId, filter),
          permissions: { canEnableAutomation: membership.role !== 'member' },
        },
      };
    }),

    createCampaign: route<WsParams>(async (ctx) => {
      const { actor, sql, workspaceId } = await scope(ctx);
      const input = await readJson(ctx.request, createCampaignInput);
      const campaign = await createCampaign(sql, actor, workspaceId, input);
      ctx.logger.info('campaign created', { workspaceId, campaignId: campaign.id });
      return { status: 201, data: { campaign } };
    }),

    getCampaign: route<CampaignParams>(async (ctx) => {
      return { data: await detail(await campaignScope(ctx)) };
    }),

    updateCampaign: route<CampaignParams>(async (ctx) => {
      const { actor, sql, workspaceId, campaignId } = await campaignScope(ctx);
      const input = await readJson(ctx.request, updateCampaignInput);
      return {
        data: { campaign: await updateCampaign(sql, actor, workspaceId, campaignId, input) },
      };
    }),

    deleteCampaign: route<CampaignParams>(async (ctx) => {
      const { actor, sql, workspaceId, campaignId } = await campaignScope(ctx);
      const { confirmName } = await readJson(ctx.request, deleteCampaignInput);
      await deleteCampaign(sql, actor, workspaceId, campaignId, confirmName);
      ctx.logger.info('campaign deleted', { workspaceId, campaignId });
      return { data: { deleted: true } };
    }),

    setCampaignStatus: route<CampaignParams>(async (ctx) => {
      const { actor, sql, workspaceId, campaignId } = await campaignScope(ctx);
      const { action } = await readJson(ctx.request, campaignStatusInput);
      return {
        data: { campaign: await setCampaignStatus(sql, actor, workspaceId, campaignId, action) },
      };
    }),

    setCampaignAutomation: route<CampaignParams>(async (ctx) => {
      const { actor, sql, workspaceId, campaignId } = await campaignScope(ctx);
      const input = await readJson(ctx.request, automationInput);
      const campaign = await setCampaignAutomation(sql, actor, workspaceId, campaignId, input);
      ctx.logger.info('campaign automation changed', { workspaceId, campaignId, mode: input.mode });
      return { data: { campaign } };
    }),

    setCampaignCvs: route<CampaignParams>(async (ctx) => {
      const { actor, sql, workspaceId, campaignId } = await campaignScope(ctx);
      const input = await readJson(ctx.request, setCampaignCvsInput);
      return {
        data: { campaign: await setCampaignCvs(sql, actor, workspaceId, campaignId, input) },
      };
    }),

    addCampaignContext: route<CampaignParams>(async (ctx) => {
      const { actor, sql, workspaceId, campaignId } = await campaignScope(ctx);
      const input = await readJson(ctx.request, addContextInput);
      return {
        status: 201,
        data: { entry: await addCampaignContext(sql, actor, workspaceId, campaignId, input) },
      };
    }),

    updateCampaignContext: route<CampaignParams & { entryId: string }>(async (ctx) => {
      const { actor, sql, workspaceId, campaignId } = await campaignScope(ctx);
      const entryId = idParam(ctx.params.entryId);
      const input = await readJson(ctx.request, updateContextInput);
      return {
        data: {
          entry: await updateCampaignContext(sql, actor, workspaceId, campaignId, entryId, input),
        },
      };
    }),

    deleteCampaignContext: route<CampaignParams & { entryId: string }>(async (ctx) => {
      const { actor, sql, workspaceId, campaignId } = await campaignScope(ctx);
      await deleteCampaignContext(sql, actor, workspaceId, campaignId, idParam(ctx.params.entryId));
      return { data: { deleted: true } };
    }),

    confirmCampaignContext: route<CampaignParams & { entryId: string }>(async (ctx) => {
      const { actor, sql, workspaceId, campaignId } = await campaignScope(ctx);
      const entryId = idParam(ctx.params.entryId);
      await readJson(ctx.request, emptyInput);
      return {
        data: { entry: await confirmCampaignContext(sql, actor, workspaceId, campaignId, entryId) },
      };
    }),

    addCampaignFact: route<CampaignParams>(async (ctx) => {
      const { actor, sql, workspaceId, campaignId } = await campaignScope(ctx);
      const input = await readJson(ctx.request, addFactInput);
      return {
        status: 201,
        data: { fact: await addCampaignFact(sql, actor, workspaceId, campaignId, input) },
      };
    }),

    editCampaignFact: route<CampaignParams & { factId: string }>(async (ctx) => {
      const { actor, sql, workspaceId, campaignId } = await campaignScope(ctx);
      const factId = idParam(ctx.params.factId);
      const { value } = await readJson(ctx.request, editFactInput);
      return {
        data: { fact: await editCampaignFact(sql, actor, workspaceId, campaignId, factId, value) },
      };
    }),

    deleteCampaignFact: route<CampaignParams & { factId: string }>(async (ctx) => {
      const { actor, sql, workspaceId, campaignId } = await campaignScope(ctx);
      await deleteCampaignFact(sql, actor, workspaceId, campaignId, idParam(ctx.params.factId));
      return { data: { deleted: true } };
    }),

    promoteCampaignFact: route<CampaignParams & { factId: string }>(async (ctx) => {
      const { actor, sql, workspaceId, campaignId } = await campaignScope(ctx);
      await readJson(ctx.request, emptyInput);
      const factId = idParam(ctx.params.factId);
      return { data: await promoteCampaignFact(sql, actor, workspaceId, campaignId, factId) };
    }),
  };
}
