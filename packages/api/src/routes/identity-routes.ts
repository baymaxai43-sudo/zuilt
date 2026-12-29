import { NotFoundError } from '@zuilt/errors';
import {
  addFact,
  addFactInput,
  addPortfolioSource,
  addPortfolioSourceInput,
  capabilities,
  completeCvUpload,
  cvDownloadUrl,
  deleteCv,
  deleteFact,
  deletePortfolioSource,
  editFact,
  editFactInput,
  extractCvVersion,
  useCvVersion,
  fetchAndExtractPortfolio,
  getCv,
  getProfile,
  listCvs,
  listPortfolio,
  portfolioReuseInput,
  reviewFact,
  reviewFactInput,
  reviewPortfolioProject,
  reviewProjectInput,
  setPortfolioReuse,
  startCvUpload,
  startCvUploadInput,
  updateCv,
  updateCvInput,
  type IdentityDeps,
} from '@zuilt/identity';
import { emptyInput, requireMembership, uuidParam } from '@zuilt/workspaces';
import { createApiRoute, readJson, type ApiContext, type RouteParams } from '../handler';
import type { ApiServices } from '../services';
import { requireUser } from '../session';

/**
 * M4 routes: professional profile, CV library and portfolio. Same rules as every
 * other route: verified session only, membership checked first (non-member → 404,
 * wrong role → 403), strict JSON bodies, same-origin writes; the database
 * re-checks everything (RLS + private.* functions) and writes the audit log.
 */

type WsParams = { workspaceId: string };

function idParam(value: string | string[] | undefined): string {
  const parsed = uuidParam.safeParse(value);
  if (!parsed.success) throw new NotFoundError();
  return parsed.data;
}

export function createIdentityRoutes(services: ApiServices) {
  const log = () => services.logger();
  const origins = () => services.allowedOrigins();
  const route = <P extends RouteParams>(
    handler: (ctx: ApiContext<P>) => Promise<{ data: unknown; status?: number }>,
  ) => createApiRoute<unknown, P>(log, handler, { allowedOrigins: origins });

  /** Verified user + membership of the path's workspace (404 for non-members). */
  async function scope<P extends WsParams>(ctx: ApiContext<P>) {
    const gateway = services.auth(ctx.request);
    const { actor } = await requireUser(gateway);
    const workspaceId = idParam(ctx.params.workspaceId);
    const sql = services.sql();
    const membership = await requireMembership(sql, actor, workspaceId);
    const adapters = services.identity();
    const deps: IdentityDeps = {
      sql,
      actor,
      storage: adapters.storage(await gateway.getAccessToken()),
      ai: adapters.ai,
      portfolio: adapters.portfolio,
      logger: ctx.logger,
    };
    return { actor, sql, workspaceId, membership, deps };
  }

  return {
    // ---- Professional profile ------------------------------------------------
    getProfile: route<WsParams>(async (ctx) => {
      const { actor, sql, workspaceId, membership, deps } = await scope(ctx);
      const [profile, portfolio] = await Promise.all([
        getProfile(sql, actor, workspaceId),
        listPortfolio(sql, actor, workspaceId),
      ]);
      return {
        data: {
          profile,
          portfolio,
          capabilities: capabilities(deps),
          permissions: { canAuthorizeReuse: membership.role !== 'member' },
        },
      };
    }),

    addFact: route<WsParams>(async (ctx) => {
      const { actor, sql, workspaceId } = await scope(ctx);
      const input = await readJson(ctx.request, addFactInput);
      return { status: 201, data: { fact: await addFact(sql, actor, workspaceId, input) } };
    }),

    editFact: route<WsParams & { factId: string }>(async (ctx) => {
      const { actor, sql, workspaceId } = await scope(ctx);
      const factId = idParam(ctx.params.factId);
      const { value } = await readJson(ctx.request, editFactInput);
      return { data: { fact: await editFact(sql, actor, workspaceId, factId, value) } };
    }),

    deleteFact: route<WsParams & { factId: string }>(async (ctx) => {
      const { actor, sql, workspaceId } = await scope(ctx);
      await deleteFact(sql, actor, workspaceId, idParam(ctx.params.factId));
      return { data: { deleted: true } };
    }),

    reviewFact: route<WsParams & { factId: string }>(async (ctx) => {
      const { actor, sql, workspaceId } = await scope(ctx);
      const factId = idParam(ctx.params.factId);
      const { decision } = await readJson(ctx.request, reviewFactInput);
      return { data: { fact: await reviewFact(sql, actor, workspaceId, factId, decision) } };
    }),

    // ---- CV library -------------------------------------------------------------
    listCvs: route<WsParams>(async (ctx) => {
      const { actor, sql, workspaceId, deps } = await scope(ctx);
      return {
        data: { cvs: await listCvs(sql, actor, workspaceId), capabilities: capabilities(deps) },
      };
    }),

    startCvUpload: route<WsParams>(async (ctx) => {
      const { workspaceId, deps } = await scope(ctx);
      const input = await readJson(ctx.request, startCvUploadInput);
      const started = await startCvUpload(deps, workspaceId, input);
      ctx.logger.info('cv upload started', {
        workspaceId,
        cvId: started.cvId,
        versionId: started.versionId,
      });
      return { status: 201, data: started };
    }),

    getCv: route<WsParams & { cvId: string }>(async (ctx) => {
      const { actor, sql, workspaceId } = await scope(ctx);
      return { data: { cv: await getCv(sql, actor, workspaceId, idParam(ctx.params.cvId)) } };
    }),

    updateCv: route<WsParams & { cvId: string }>(async (ctx) => {
      const { actor, sql, workspaceId } = await scope(ctx);
      const cvId = idParam(ctx.params.cvId);
      const input = await readJson(ctx.request, updateCvInput);
      return { data: { cv: await updateCv(sql, actor, workspaceId, cvId, input) } };
    }),

    deleteCv: route<WsParams & { cvId: string }>(async (ctx) => {
      const { workspaceId, deps } = await scope(ctx);
      const cvId = idParam(ctx.params.cvId);
      const result = await deleteCv(deps, workspaceId, cvId);
      ctx.logger.info('cv deleted', { workspaceId, cvId, filesRemoved: result.filesRemoved });
      return { data: result };
    }),

    completeCvUpload: route<WsParams & { cvId: string; versionId: string }>(async (ctx) => {
      const { workspaceId, deps } = await scope(ctx);
      await readJson(ctx.request, emptyInput);
      const cvId = idParam(ctx.params.cvId);
      const versionId = idParam(ctx.params.versionId);
      return { data: await completeCvUpload(deps, workspaceId, cvId, versionId) };
    }),

    extractCvVersion: route<WsParams & { cvId: string; versionId: string }>(async (ctx) => {
      const { workspaceId, deps } = await scope(ctx);
      await readJson(ctx.request, emptyInput);
      const cvId = idParam(ctx.params.cvId);
      const versionId = idParam(ctx.params.versionId);
      const outcome = await extractCvVersion(deps, workspaceId, cvId, versionId);
      ctx.logger.info('cv extracted', { workspaceId, versionId, facts: outcome.factCount });
      return { data: outcome };
    }),

    /** One-flow chat: read this CV version and put what it says in the profile now. */
    useCvVersion: route<WsParams & { cvId: string; versionId: string }>(async (ctx) => {
      const { workspaceId, deps } = await scope(ctx);
      await readJson(ctx.request, emptyInput);
      const cvId = idParam(ctx.params.cvId);
      const versionId = idParam(ctx.params.versionId);
      return { data: await useCvVersion(deps, workspaceId, cvId, versionId) };
    }),

    downloadCvVersion: route<WsParams & { cvId: string; versionId: string }>(async (ctx) => {
      const { workspaceId, deps } = await scope(ctx);
      const cvId = idParam(ctx.params.cvId);
      const versionId = idParam(ctx.params.versionId);
      return { data: await cvDownloadUrl(deps, workspaceId, cvId, versionId) };
    }),

    // ---- Portfolio ----------------------------------------------------------------
    listPortfolio: route<WsParams>(async (ctx) => {
      const { actor, sql, workspaceId, deps } = await scope(ctx);
      return {
        data: {
          sources: await listPortfolio(sql, actor, workspaceId),
          capabilities: capabilities(deps),
        },
      };
    }),

    addPortfolioSource: route<WsParams>(async (ctx) => {
      const { workspaceId, deps } = await scope(ctx);
      const { url } = await readJson(ctx.request, addPortfolioSourceInput);
      return { status: 201, data: { source: await addPortfolioSource(deps, workspaceId, url) } };
    }),

    deletePortfolioSource: route<WsParams & { sourceId: string }>(async (ctx) => {
      const { actor, sql, workspaceId } = await scope(ctx);
      await deletePortfolioSource(sql, actor, workspaceId, idParam(ctx.params.sourceId));
      return { data: { deleted: true } };
    }),

    fetchPortfolioSource: route<WsParams & { sourceId: string }>(async (ctx) => {
      const { workspaceId, deps } = await scope(ctx);
      await readJson(ctx.request, emptyInput);
      const sourceId = idParam(ctx.params.sourceId);
      return { data: await fetchAndExtractPortfolio(deps, workspaceId, sourceId) };
    }),

    setPortfolioReuse: route<WsParams & { sourceId: string }>(async (ctx) => {
      const { actor, sql, workspaceId } = await scope(ctx);
      const sourceId = idParam(ctx.params.sourceId);
      const { authorized } = await readJson(ctx.request, portfolioReuseInput);
      await setPortfolioReuse(sql, actor, workspaceId, sourceId, authorized);
      return { data: { reuseAuthorized: authorized } };
    }),

    reviewPortfolioProject: route<WsParams & { projectId: string }>(async (ctx) => {
      const { actor, sql, workspaceId } = await scope(ctx);
      const projectId = idParam(ctx.params.projectId);
      const { decision, edits } = await readJson(ctx.request, reviewProjectInput);
      await reviewPortfolioProject(sql, actor, workspaceId, projectId, decision, edits);
      return { data: { reviewed: true } };
    }),
  };
}
