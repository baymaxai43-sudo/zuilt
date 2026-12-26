import { NotFoundError } from '@zuilt/errors';
import {
  AGENT_RATE_LIMITS,
  answerClarification,
  answerClarificationInput,
  assessConversation,
  conversationListQuery,
  createConversation,
  createConversationInput,
  deleteConversation,
  dismissClarification,
  getConversationDetail,
  listConversations,
  listAgentExecutions,
  postMessageInput,
  renameConversation,
  renameConversationInput,
  sendAgentMessage,
  type ConversationDetail,
} from '@zuilt/agent';
import type { Sql, UserActor } from '@zuilt/db';
import { emptyInput, requireMembership, uuidParam } from '@zuilt/workspaces';
import { createApiRoute, readJson, type ApiContext, type RouteParams } from '@/lib/api/handler';
import type { WebServices } from './services';
import { requireUser } from './session';

/**
 * M6 routes: the central agent. Same rules as every other route: verified session only,
 * membership checked first (non-member → 404), conversations visible only to the
 * member who started them, strict JSON bodies, same-origin writes. Posting a message is
 * the only route that can call the AI provider; it is rate limited per user and
 * workspace in the database (private.begin_ai_call → 429).
 */

type WsParams = { workspaceId: string };
type ConvParams = WsParams & { conversationId: string };
type ClarParams = ConvParams & { clarificationId: string };

function idParam(value: string | string[] | undefined): string {
  const parsed = uuidParam.safeParse(value);
  if (!parsed.success) throw new NotFoundError();
  return parsed.data;
}

export function createAgentRoutes(services: WebServices) {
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

  const aiConfigured = () => services.identity().ai.isConfigured();

  /** The conversation view: messages, questions, suggestions, and what is known/missing now. */
  async function detail(
    sql: Sql,
    actor: UserActor,
    workspaceId: string,
    conversationId: string,
  ): Promise<ConversationDetail & { assessment: unknown; aiConfigured: boolean }> {
    const d = await getConversationDetail(sql, actor, workspaceId, conversationId);
    const { assessment } = await assessConversation(sql, actor, d.conversation);
    return { ...d, assessment, aiConfigured: aiConfigured() };
  }

  return {
    listAgentExecutions: route<WsParams>(async (ctx) => {
      const { actor, sql, workspaceId } = await scope(ctx);
      return { data: { executions: await listAgentExecutions(sql, actor, workspaceId) } };
    }),

    agentStatus: route<WsParams>(async (ctx) => {
      await scope(ctx);
      return { data: { aiConfigured: aiConfigured(), rateLimits: AGENT_RATE_LIMITS } };
    }),

    listConversations: route<WsParams>(async (ctx) => {
      const { actor, sql, workspaceId } = await scope(ctx);
      const query = conversationListQuery.parse(
        Object.fromEntries(new URL(ctx.request.url).searchParams),
      );
      return {
        data: {
          conversations: await listConversations(sql, actor, workspaceId, query),
          aiConfigured: aiConfigured(),
        },
      };
    }),

    createConversation: route<WsParams>(async (ctx) => {
      const { actor, sql, workspaceId } = await scope(ctx);
      const input = await readJson(ctx.request, createConversationInput);
      const conversation = await createConversation(sql, actor, workspaceId, input);
      ctx.logger.info('agent conversation created', {
        workspaceId,
        conversationId: conversation.id,
      });
      return { status: 201, data: { conversation } };
    }),

    getConversation: route<ConvParams>(async (ctx) => {
      const { actor, sql, workspaceId } = await scope(ctx);
      return { data: await detail(sql, actor, workspaceId, idParam(ctx.params.conversationId)) };
    }),

    renameConversation: route<ConvParams>(async (ctx) => {
      const { actor, sql, workspaceId } = await scope(ctx);
      const { title } = await readJson(ctx.request, renameConversationInput);
      const conversation = await renameConversation(
        sql,
        actor,
        workspaceId,
        idParam(ctx.params.conversationId),
        title,
      );
      return { data: { conversation } };
    }),

    deleteConversation: route<ConvParams>(async (ctx) => {
      const { actor, sql, workspaceId } = await scope(ctx);
      await deleteConversation(sql, actor, workspaceId, idParam(ctx.params.conversationId));
      return { data: { deleted: true } };
    }),

    postAgentMessage: route<ConvParams>(async (ctx) => {
      const { actor, sql, workspaceId } = await scope(ctx);
      const conversationId = idParam(ctx.params.conversationId);
      const { content } = await readJson(ctx.request, postMessageInput);
      const { outcome } = await sendAgentMessage(
        { sql, actor, ai: services.identity().ai, logger: ctx.logger },
        workspaceId,
        conversationId,
        content,
      );
      return {
        status: 201,
        data: { outcome, ...(await detail(sql, actor, workspaceId, conversationId)) },
      };
    }),

    answerClarification: route<ClarParams>(async (ctx) => {
      const { actor, sql, workspaceId } = await scope(ctx);
      const conversationId = idParam(ctx.params.conversationId);
      const { answer } = await readJson(ctx.request, answerClarificationInput);
      const saved = await answerClarification(
        sql,
        actor,
        workspaceId,
        conversationId,
        idParam(ctx.params.clarificationId),
        answer,
      );
      return { data: { saved, ...(await detail(sql, actor, workspaceId, conversationId)) } };
    }),

    dismissClarification: route<ClarParams>(async (ctx) => {
      const { actor, sql, workspaceId } = await scope(ctx);
      const conversationId = idParam(ctx.params.conversationId);
      await readJson(ctx.request, emptyInput);
      await dismissClarification(
        sql,
        actor,
        workspaceId,
        conversationId,
        idParam(ctx.params.clarificationId),
      );
      return { data: await detail(sql, actor, workspaceId, conversationId) };
    }),
  };
}
