import { NotFoundError, toErrorEnvelope } from '@zuilt/errors';
import { z } from 'zod';
import {
  AGENT_ACTION_LIMITS,
  AGENT_RATE_LIMITS,
  addMemory,
  addMemoryInput,
  buildBriefing,
  cancelAction,
  clearMemories,
  confirmAction,
  deleteMemory,
  getConversation,
  getConversationExtras,
  getOutreachSettings,
  outreachSettingsInput,
  updateOutreachSettings,
  listMemories,
  runAssistantTurn,
  runningTurns,
  type AssistantEvent,
  type ConversationExtras,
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
  type ConversationDetail,
} from '@zuilt/agent';
import type { Sql, UserActor } from '@zuilt/db';
import { emptyInput, requireMembership, uuidParam } from '@zuilt/workspaces';
import {
  createApiRoute,
  createStreamRoute,
  readJson,
  sseEvent,
  type ApiContext,
  type RouteParams,
} from '../handler';
import type { ApiServices } from '../services';
import { requireUser } from '../session';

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
type MemoryParams = WsParams & { memoryId: string };
type ActionParams = WsParams & { actionId: string };

const briefingQuery = z.object({ campaignId: uuidParam.optional() }).strict();

/** Keep-alive comment so proxies do not close a quiet stream (ms). */
const SSE_HEARTBEAT_MS = 15_000;

function idParam(value: string | string[] | undefined): string {
  const parsed = uuidParam.safeParse(value);
  if (!parsed.success) throw new NotFoundError();
  return parsed.data;
}

export function createAgentRoutes(services: ApiServices) {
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

  const aiConfigured = () => services.identity().ai.isConfigured();

  /** The conversation view: messages, questions, suggestions, and what is known/missing now. */
  async function detail(
    sql: Sql,
    actor: UserActor,
    workspaceId: string,
    conversationId: string,
  ): Promise<
    ConversationDetail &
      ConversationExtras & { assessment: unknown; aiConfigured: boolean; running: boolean }
  > {
    // Messages and cards are read together. The rule checks are a nicety: a thread must
    // always open, so a failure there is logged and the thread opens without them.
    const [d, extras] = await Promise.all([
      getConversationDetail(sql, actor, workspaceId, conversationId),
      getConversationExtras(sql, actor, conversationId),
    ]);
    const assessment = await assessConversation(sql, actor, d.conversation).then(
      (r) => r.assessment as unknown,
      (error: unknown) => {
        log().warn('conversation checks unavailable', { conversationId, err: error });
        return { requirements: [], blocked: false, questions: [] };
      },
    );
    return {
      ...d,
      ...extras,
      assessment,
      aiConfigured: aiConfigured(),
      running: runningTurns.isRunning(conversationId),
    };
  }

  const stream = <P extends RouteParams>(handler: Parameters<typeof createStreamRoute<P>>[1]) =>
    createStreamRoute<P>(log, handler, { allowedOrigins: origins });

  return {
    listAgentExecutions: route<WsParams>(async (ctx) => {
      const { actor, sql, workspaceId } = await scope(ctx);
      return { data: { executions: await listAgentExecutions(sql, actor, workspaceId) } };
    }),

    agentStatus: route<WsParams>(async (ctx) => {
      await scope(ctx);
      return {
        data: {
          aiConfigured: aiConfigured(),
          rateLimits: AGENT_RATE_LIMITS,
          actionLimits: AGENT_ACTION_LIMITS,
        },
      };
    }),

    listConversations: route<WsParams>(async (ctx) => {
      const { actor, sql, workspaceId } = await scope(ctx);
      const query = conversationListQuery.parse(
        Object.fromEntries(new URL(ctx.request.url).searchParams),
      );
      return {
        data: {
          conversations: (await listConversations(sql, actor, workspaceId, query)).map((c) => ({
            ...c,
            running: runningTurns.isRunning(c.id),
          })),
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

    /** Non-streaming fallback: the whole turn, then the updated conversation. */
    postAgentMessage: route<ConvParams>(async (ctx) => {
      const { actor, sql, workspaceId } = await scope(ctx);
      const conversationId = idParam(ctx.params.conversationId);
      const { content } = await readJson(ctx.request, postMessageInput);
      const { outcome } = await runAssistantTurn(
        { sql, actor, ai: services.identity().ai, logger: ctx.logger },
        workspaceId,
        conversationId,
        content,
        { signal: ctx.request.signal },
      );
      return {
        status: 201,
        data: { outcome, ...(await detail(sql, actor, workspaceId, conversationId)) },
      };
    }),

    /**
     * The same turn, streamed as server-sent events: `start`, `delta` (reply text as it is
     * written), `tool` (what the assistant is looking at), `action` (a confirm card, or an
     * Autopilot action that ran), `memory`, then `done` — or `error`. Closing the
     * connection (a reload, a closed tab) does NOT cancel the turn: it finishes and is saved,
     * and a reopened thread picks it up. Only the explicit Stop route cancels.
     */
    streamAgentMessage: stream<ConvParams>(async (ctx) => {
      const { actor, sql, workspaceId } = await scope(ctx);
      const conversationId = idParam(ctx.params.conversationId);
      const { content } = await readJson(ctx.request, postMessageInput);
      const encoder = new TextEncoder();
      const abort = new AbortController();
      let sink!: ReadableStreamDefaultController<Uint8Array>;
      let closed = false;
      const write = (chunk: string) => {
        if (closed) return;
        try {
          sink.enqueue(encoder.encode(chunk));
        } catch {
          closed = true;
        }
      };
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          sink = controller;
        },
        cancel() {
          // The reader went away (reload, closed tab): stop writing, keep the turn running.
          closed = true;
        },
      });
      let markStarted!: () => void;
      let failBeforeStart!: (error: unknown) => void;
      let isStarted = false;
      const started = new Promise<void>((resolve, reject) => {
        markStarted = () => {
          isStarted = true;
          resolve();
        };
        failBeforeStart = reject;
      });
      const heartbeat = setInterval(() => write(': ping\n\n'), SSE_HEARTBEAT_MS);
      const turn = runAssistantTurn(
        { sql, actor, ai: services.identity().ai, logger: ctx.logger },
        workspaceId,
        conversationId,
        content,
        {
          signal: abort.signal,
          emit: (event: AssistantEvent) => {
            if (event.type === 'start') markStarted();
            write(sseEvent(event.type, event));
          },
        },
      );
      void turn
        .then(
          () => markStarted(),
          (error: unknown) => {
            if (!isStarted) return failBeforeStart(error);
            ctx.logger.error('assistant stream failed', { err: error });
            write(sseEvent('error', toErrorEnvelope(error, ctx.requestId).error));
          },
        )
        .finally(() => {
          clearInterval(heartbeat);
          if (!closed) {
            closed = true;
            try {
              sink.close();
            } catch {
              // already closed by the client
            }
          }
        });
      await started; // errors before the turn starts answer with the JSON envelope
      return { stream: body };
    }),

    /** Stop button: cancel the member's running turn in this conversation. */
    cancelAgentTurn: route<ConvParams>(async (ctx) => {
      const { actor, sql, workspaceId } = await scope(ctx);
      const conversationId = idParam(ctx.params.conversationId);
      await readJson(ctx.request, emptyInput);
      await getConversation(sql, actor, workspaceId, conversationId);
      const cancelled = runningTurns.cancel(conversationId, actor.userId);
      ctx.logger.info('assistant turn cancel requested', { conversationId, cancelled });
      return { data: { cancelled } };
    }),

    getAgentBriefing: route<WsParams>(async (ctx) => {
      const { actor, sql, workspaceId } = await scope(ctx);
      const { campaignId } = briefingQuery.parse(
        Object.fromEntries(new URL(ctx.request.url).searchParams),
      );
      return {
        data: { briefing: await buildBriefing(sql, actor, workspaceId, campaignId ?? null) },
      };
    }),

    getOutreachSettings: route<WsParams>(async (ctx) => {
      const { actor, sql, workspaceId } = await scope(ctx);
      return { data: { settings: await getOutreachSettings(sql, actor, workspaceId) } };
    }),

    updateOutreachSettings: route<WsParams>(async (ctx) => {
      const { actor, sql, workspaceId } = await scope(ctx);
      const input = await readJson(ctx.request, outreachSettingsInput);
      const settings = await updateOutreachSettings(sql, actor, workspaceId, input);
      ctx.logger.info('outreach settings changed', { workspaceId });
      return { data: { settings } };
    }),

    listAgentMemories: route<WsParams>(async (ctx) => {
      const { actor, sql, workspaceId } = await scope(ctx);
      return { data: { memories: await listMemories(sql, actor, workspaceId) } };
    }),

    addAgentMemory: route<WsParams>(async (ctx) => {
      const { actor, sql, workspaceId } = await scope(ctx);
      const input = await readJson(ctx.request, addMemoryInput);
      return { status: 201, data: { memory: await addMemory(sql, actor, workspaceId, input) } };
    }),

    deleteAgentMemory: route<MemoryParams>(async (ctx) => {
      const { actor, sql, workspaceId } = await scope(ctx);
      await deleteMemory(sql, actor, workspaceId, idParam(ctx.params.memoryId));
      return { data: { deleted: true } };
    }),

    clearAgentMemories: route<WsParams>(async (ctx) => {
      const { actor, sql, workspaceId } = await scope(ctx);
      return { data: { deleted: await clearMemories(sql, actor, workspaceId) } };
    }),

    confirmAgentAction: route<ActionParams>(async (ctx) => {
      const { actor, sql, workspaceId } = await scope(ctx);
      await readJson(ctx.request, emptyInput);
      const action = await confirmAction(
        { sql, actor, ai: services.identity().ai, logger: ctx.logger },
        workspaceId,
        idParam(ctx.params.actionId),
      );
      return { data: { action } };
    }),

    cancelAgentAction: route<ActionParams>(async (ctx) => {
      const { actor, sql, workspaceId } = await scope(ctx);
      await readJson(ctx.request, emptyInput);
      const action = await cancelAction(sql, actor, workspaceId, idParam(ctx.params.actionId));
      return { data: { action } };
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
