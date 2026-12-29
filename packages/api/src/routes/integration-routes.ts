import { NotFoundError } from '@zuilt/errors';
import { cancelFollowUp, scheduleFollowUp, scheduleFollowUpInput } from '@zuilt/applications';
import {
  completeGmailConnection,
  disconnectGmail,
  getGmailIntegration,
  startGmailConnection,
} from '@zuilt/integrations';
import { emptyInput, requireMembership, uuidParam } from '@zuilt/workspaces';
import {
  createApiRoute,
  readJson,
  resolveRequestId,
  type ApiContext,
  type RouteHandler,
  type RouteParams,
} from '../handler';
import type { ApiServices } from '../services';
import { requireUser } from '../session';

/**
 * M10 routes: the member's own Gmail connection (send-only; connect starts Google OAuth with
 * state + PKCE, disconnect revokes at Google and deletes the encrypted token), the OAuth
 * callback, and follow-up scheduling. Tokens never leave the backend: no response carries a
 * token, a code or a state.
 *
 * The callback (GET /api/integrations/gmail/callback) is the one route without a bearer
 * token: Google redirects the member's browser to it. The single-use state (stored hashed,
 * 10 minute expiry) proves which member started the connection; the route then redirects to
 * the web app's Settings → Integrations page with only `gmail=connected` or
 * `gmail=error&reason=<slug>`. Its URL (which carries the code) is never logged.
 */

type WsParams = { workspaceId: string };
type ApplicationParams = WsParams & { applicationId: string };
type FollowUpParams = WsParams & { followUpId: string };

function idParam(value: string | string[] | undefined): string {
  const parsed = uuidParam.safeParse(value);
  if (!parsed.success) throw new NotFoundError();
  return parsed.data;
}

export const INTEGRATIONS_PAGE_PATH = '/app/settings/integrations';

export function createIntegrationRoutes(services: ApiServices) {
  const log = () => services.logger();
  const origins = () => services.allowedOrigins();
  const gmail = () => services.gmail?.() ?? null;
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

  const gmailCallback: RouteHandler = async (request) => {
    const requestId = resolveRequestId(request);
    const logger = log().child({ requestId });
    const url = new URL(request.url);
    const target = new URL(INTEGRATIONS_PAGE_PATH, services.env().APP_URL);
    try {
      const result = await completeGmailConnection(services.sql(), gmail(), {
        state: url.searchParams.get('state'),
        code: url.searchParams.get('code'),
        error: url.searchParams.get('error'),
      });
      if (result.result === 'connected') {
        target.searchParams.set('gmail', 'connected');
        logger.info('gmail connected', { workspaceId: result.workspaceId });
      } else {
        target.searchParams.set('gmail', 'error');
        target.searchParams.set('reason', result.reason);
        logger.warn('gmail connection not completed', { reason: result.reason });
      }
    } catch (error) {
      // Only the error's kind: database errors can carry parameters (ciphertexts).
      logger.error('gmail callback failed', {
        errorName: error instanceof Error ? error.name : typeof error,
        errorCode: (error as { code?: unknown } | null)?.code ?? null,
      });
      target.searchParams.set('gmail', 'error');
      target.searchParams.set('reason', 'server_error');
    }
    return new Response(null, {
      status: 303,
      headers: {
        location: target.toString(),
        'cache-control': 'no-store',
        'referrer-policy': 'no-referrer',
        'x-request-id': requestId,
      },
    });
  };

  return {
    gmailCallback,

    getIntegrations: route<WsParams>(async (ctx) => {
      const s = await scope(ctx);
      return { data: { gmail: await getGmailIntegration(s.sql, s.actor, s.workspaceId, gmail()) } };
    }),

    connectGmail: route<WsParams>(async (ctx) => {
      const s = await scope(ctx);
      await readJson(ctx.request, emptyInput);
      const started = await startGmailConnection(s.sql, s.actor, s.workspaceId, gmail());
      ctx.logger.info('gmail connection started', { workspaceId: s.workspaceId });
      return { data: started };
    }),

    disconnectGmail: route<WsParams>(async (ctx) => {
      const s = await scope(ctx);
      await readJson(ctx.request, emptyInput);
      const result = await disconnectGmail(s.sql, s.actor, s.workspaceId, gmail());
      ctx.logger.info('gmail disconnected', { workspaceId: s.workspaceId, revoke: result.revoke });
      return { data: result };
    }),

    scheduleFollowUp: route<ApplicationParams>(async (ctx) => {
      const s = await scope(ctx);
      const applicationId = idParam(ctx.params.applicationId);
      const input = await readJson(ctx.request, scheduleFollowUpInput);
      const followUp = await scheduleFollowUp(s.sql, s.actor, s.workspaceId, applicationId, input);
      ctx.logger.info('follow-up scheduled', {
        workspaceId: s.workspaceId,
        applicationId,
        followUpId: followUp.id,
        status: followUp.status,
      });
      return { status: 201, data: { followUp } };
    }),

    cancelFollowUp: route<FollowUpParams>(async (ctx) => {
      const s = await scope(ctx);
      const followUpId = idParam(ctx.params.followUpId);
      await readJson(ctx.request, emptyInput);
      return {
        data: { followUp: await cancelFollowUp(s.sql, s.actor, s.workspaceId, followUpId) },
      };
    }),
  };
}
