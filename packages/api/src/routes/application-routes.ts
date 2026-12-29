import { z } from 'zod';
import { NotFoundError } from '@zuilt/errors';
import {
  APPLICATION_FILTERS,
  APPROVAL_FILTERS,
  cancelApproval,
  createApplication,
  createApplicationInput,
  decideApproval,
  decideApprovalInput,
  generateApplicationDocument,
  generateDocumentInput,
  getApplication,
  listApplications,
  listApprovals,
  requestApproval,
  requestApprovalInput,
  saveApplicationDocument,
  saveDocumentInput,
  setApplicationCv,
  setApplicationCvInput,
  setApplicationStage,
  setApplicationStageInput,
  updateApplicationInput,
  updateApplicationNotes,
} from '@zuilt/applications';
import { emptyInput, requireMembership, uuidParam } from '@zuilt/workspaces';
import { createApiRoute, readJson, type ApiContext, type RouteParams } from '../handler';
import type { ApiServices } from '../services';
import { requireUser } from '../session';

/**
 * M9 routes: applications per opportunity, AI drafts (CV tailoring, cover letters,
 * answers, outreach and follow-up messages), a person's own edits, approvals for external
 * actions and application tracking. Verified session only, membership first, strict
 * bodies, same-origin writes. Draft generation calls the AI provider, so the database
 * rate limits it (5 a minute and 40 a day per member, 200 a day per workspace) and records
 * every call in ai_usage_events. Approving records authorisation only: nothing is sent
 * or submitted outside ZUILT in this version.
 */

type WsParams = { workspaceId: string };
type CampaignParams = WsParams & { campaignId: string };
type ApplicationParams = WsParams & { applicationId: string };
type ApprovalParams = WsParams & { approvalId: string };

function idParam(value: string | string[] | undefined): string {
  const parsed = uuidParam.safeParse(value);
  if (!parsed.success) throw new NotFoundError();
  return parsed.data;
}

const applicationFilter = z.enum(APPLICATION_FILTERS).catch('active');
const approvalFilter = z.enum(APPROVAL_FILTERS).catch('pending');

export function createApplicationRoutes(services: ApiServices) {
  const log = () => services.logger();
  const origins = () => services.allowedOrigins();
  const route = <P extends RouteParams>(
    handler: (ctx: ApiContext<P>) => Promise<{ data: unknown; status?: number }>,
  ) => createApiRoute<unknown, P>(log, handler, { allowedOrigins: origins });

  async function scope<P extends WsParams>(ctx: ApiContext<P>) {
    const { actor } = await requireUser(services.auth(ctx.request));
    const workspaceId = idParam(ctx.params.workspaceId);
    const sql = services.sql();
    await requireMembership(sql, actor, workspaceId);
    return { actor, sql, workspaceId };
  }

  const detail = async (s: Awaited<ReturnType<typeof scope>>, applicationId: string) =>
    getApplication(s.sql, s.actor, s.workspaceId, applicationId, {
      aiConfigured: services.identity().ai.isConfigured(),
      emailSending: (services.gmail?.() ?? null) !== null,
    });

  return {
    listApplications: route<WsParams>(async (ctx) => {
      const s = await scope(ctx);
      const params = new URL(ctx.request.url).searchParams;
      const campaign = uuidParam.safeParse(params.get('campaignId') ?? undefined);
      return {
        data: {
          applications: await listApplications(s.sql, s.actor, s.workspaceId, {
            filter: applicationFilter.parse(params.get('filter') ?? undefined),
            campaignId: campaign.success ? campaign.data : null,
          }),
        },
      };
    }),

    listApprovals: route<WsParams>(async (ctx) => {
      const s = await scope(ctx);
      const filter = approvalFilter.parse(
        new URL(ctx.request.url).searchParams.get('filter') ?? undefined,
      );
      return {
        data: { approvals: await listApprovals(s.sql, s.actor, s.workspaceId, { filter }) },
      };
    }),

    createApplication: route<CampaignParams>(async (ctx) => {
      const s = await scope(ctx);
      const campaignId = idParam(ctx.params.campaignId);
      const input = await readJson(ctx.request, createApplicationInput);
      const application = await createApplication(s.sql, s.actor, s.workspaceId, campaignId, input);
      ctx.logger.info('application created', {
        workspaceId: s.workspaceId,
        campaignId,
        applicationId: application.id,
      });
      return { status: 201, data: { application } };
    }),

    getApplication: route<ApplicationParams>(async (ctx) => {
      const s = await scope(ctx);
      return { data: await detail(s, idParam(ctx.params.applicationId)) };
    }),

    updateApplication: route<ApplicationParams>(async (ctx) => {
      const s = await scope(ctx);
      const applicationId = idParam(ctx.params.applicationId);
      const { notes } = await readJson(ctx.request, updateApplicationInput);
      await updateApplicationNotes(s.sql, s.actor, s.workspaceId, applicationId, notes || null);
      return { data: await detail(s, applicationId) };
    }),

    setApplicationCv: route<ApplicationParams>(async (ctx) => {
      const s = await scope(ctx);
      const applicationId = idParam(ctx.params.applicationId);
      const { cvId } = await readJson(ctx.request, setApplicationCvInput);
      await setApplicationCv(s.sql, s.actor, s.workspaceId, applicationId, cvId);
      return { data: await detail(s, applicationId) };
    }),

    generateApplicationDocument: route<ApplicationParams>(async (ctx) => {
      const s = await scope(ctx);
      const applicationId = idParam(ctx.params.applicationId);
      const input = await readJson(ctx.request, generateDocumentInput);
      const document = await generateApplicationDocument(
        s.sql,
        s.actor,
        services.identity().ai,
        s.workspaceId,
        applicationId,
        input,
      );
      ctx.logger.info('application draft written', {
        workspaceId: s.workspaceId,
        applicationId,
        kind: document.kind,
        version: document.version,
        grounding: document.groundingStatus,
        removed: document.grounding.removed.length,
      });
      return { status: 201, data: { document } };
    }),

    saveApplicationDocument: route<ApplicationParams>(async (ctx) => {
      const s = await scope(ctx);
      const applicationId = idParam(ctx.params.applicationId);
      const input = await readJson(ctx.request, saveDocumentInput);
      const document = await saveApplicationDocument(
        s.sql,
        s.actor,
        s.workspaceId,
        applicationId,
        input,
      );
      return { status: 201, data: { document } };
    }),

    requestApplicationApproval: route<ApplicationParams>(async (ctx) => {
      const s = await scope(ctx);
      const applicationId = idParam(ctx.params.applicationId);
      const input = await readJson(ctx.request, requestApprovalInput);
      const approval = await requestApproval(s.sql, s.actor, s.workspaceId, applicationId, input);
      ctx.logger.info('approval requested', {
        workspaceId: s.workspaceId,
        applicationId,
        approvalId: approval.id,
        actionType: approval.actionType,
        status: approval.status,
        reason: approval.decisionReason,
      });
      return { status: 201, data: { approval } };
    }),

    setApplicationStage: route<ApplicationParams>(async (ctx) => {
      const s = await scope(ctx);
      const applicationId = idParam(ctx.params.applicationId);
      const input = await readJson(ctx.request, setApplicationStageInput);
      return {
        data: {
          application: await setApplicationStage(
            s.sql,
            s.actor,
            s.workspaceId,
            applicationId,
            input,
          ),
        },
      };
    }),

    decideApproval: route<ApprovalParams>(async (ctx) => {
      const s = await scope(ctx);
      const approvalId = idParam(ctx.params.approvalId);
      const input = await readJson(ctx.request, decideApprovalInput);
      const approval = await decideApproval(s.sql, s.actor, s.workspaceId, approvalId, input);
      ctx.logger.info('approval decided', {
        workspaceId: s.workspaceId,
        approvalId,
        decision: input.decision,
      });
      return { data: { approval } };
    }),

    cancelApproval: route<ApprovalParams>(async (ctx) => {
      const s = await scope(ctx);
      const approvalId = idParam(ctx.params.approvalId);
      await readJson(ctx.request, emptyInput);
      return {
        data: { approval: await cancelApproval(s.sql, s.actor, s.workspaceId, approvalId) },
      };
    }),
  };
}
