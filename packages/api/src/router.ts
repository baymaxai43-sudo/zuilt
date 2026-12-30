import { MethodNotAllowedError, NotFoundError } from './errors';
import { createApiRoute, type RouteHandler, type RouteParams } from './handler';
import { buildHealthReport, type HealthDeps } from './health';
import type { Routes } from './routes/routes';
import type { ApiServices } from './services';

/**
 * Path table of the backend API: the same paths and methods the Next.js API routes
 * served before the API moved to Rumpty (docs/api.md). `:name` segments become route
 * params. When a literal and a `:param` segment both match, the literal wins
 * (`POST /api/workspaces/active` is not a workspace id).
 */

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export const API_ROUTES: ReadonlyArray<readonly [HttpMethod, string, keyof Routes]> = [
  // Current user and invitations
  ['GET', '/api/me', 'me'],
  ['GET', '/api/me/invitations', 'myInvitations'],
  ['POST', '/api/invitations/preview', 'previewInvitation'],
  ['POST', '/api/invitations/accept', 'acceptInvitation'],
  ['POST', '/api/onboarding/cv', 'onboardingCv'],
  // Workspaces (M2, M3)
  ['GET', '/api/workspaces', 'listWorkspaces'],
  ['POST', '/api/workspaces', 'createWorkspace'],
  ['POST', '/api/workspaces/active', 'switchWorkspace'],
  ['GET', '/api/workspaces/:workspaceId', 'getWorkspace'],
  ['PATCH', '/api/workspaces/:workspaceId', 'updateWorkspace'],
  ['DELETE', '/api/workspaces/:workspaceId', 'deleteWorkspace'],
  ['POST', '/api/workspaces/:workspaceId/leave', 'leaveWorkspace'],
  ['POST', '/api/workspaces/:workspaceId/transfer-ownership', 'transferOwnership'],
  ['GET', '/api/workspaces/:workspaceId/members', 'listMembers'],
  ['PATCH', '/api/workspaces/:workspaceId/members/:userId', 'updateMember'],
  ['DELETE', '/api/workspaces/:workspaceId/members/:userId', 'removeMember'],
  ['GET', '/api/workspaces/:workspaceId/invitations', 'listInvitations'],
  ['POST', '/api/workspaces/:workspaceId/invitations', 'createInvitation'],
  ['DELETE', '/api/workspaces/:workspaceId/invitations/:invitationId', 'revokeInvitation'],
  // Professional profile, CV library, portfolio (M4)
  ['GET', '/api/workspaces/:workspaceId/profile', 'getProfile'],
  ['POST', '/api/workspaces/:workspaceId/profile/facts', 'addFact'],
  ['PATCH', '/api/workspaces/:workspaceId/profile/facts/:factId', 'editFact'],
  ['DELETE', '/api/workspaces/:workspaceId/profile/facts/:factId', 'deleteFact'],
  ['POST', '/api/workspaces/:workspaceId/profile/facts/:factId/review', 'reviewFact'],
  ['GET', '/api/workspaces/:workspaceId/cvs', 'listCvs'],
  ['POST', '/api/workspaces/:workspaceId/cvs/uploads', 'startCvUpload'],
  ['GET', '/api/workspaces/:workspaceId/cvs/:cvId', 'getCv'],
  ['PATCH', '/api/workspaces/:workspaceId/cvs/:cvId', 'updateCv'],
  ['DELETE', '/api/workspaces/:workspaceId/cvs/:cvId', 'deleteCv'],
  [
    'POST',
    '/api/workspaces/:workspaceId/cvs/:cvId/versions/:versionId/complete',
    'completeCvUpload',
  ],
  [
    'POST',
    '/api/workspaces/:workspaceId/cvs/:cvId/versions/:versionId/extract',
    'extractCvVersion',
  ],
  ['POST', '/api/workspaces/:workspaceId/cvs/:cvId/versions/:versionId/use', 'useCvVersion'],
  [
    'GET',
    '/api/workspaces/:workspaceId/cvs/:cvId/versions/:versionId/download',
    'downloadCvVersion',
  ],
  ['GET', '/api/workspaces/:workspaceId/portfolio/sources', 'listPortfolio'],
  ['POST', '/api/workspaces/:workspaceId/portfolio/sources', 'addPortfolioSource'],
  ['DELETE', '/api/workspaces/:workspaceId/portfolio/sources/:sourceId', 'deletePortfolioSource'],
  [
    'POST',
    '/api/workspaces/:workspaceId/portfolio/sources/:sourceId/fetch',
    'fetchPortfolioSource',
  ],
  ['POST', '/api/workspaces/:workspaceId/portfolio/sources/:sourceId/reuse', 'setPortfolioReuse'],
  [
    'POST',
    '/api/workspaces/:workspaceId/portfolio/projects/:projectId/review',
    'reviewPortfolioProject',
  ],
  // Campaigns (M5)
  ['GET', '/api/workspaces/:workspaceId/campaigns', 'listCampaigns'],
  ['POST', '/api/workspaces/:workspaceId/campaigns', 'createCampaign'],
  ['GET', '/api/workspaces/:workspaceId/campaigns/:campaignId', 'getCampaign'],
  ['PATCH', '/api/workspaces/:workspaceId/campaigns/:campaignId', 'updateCampaign'],
  ['DELETE', '/api/workspaces/:workspaceId/campaigns/:campaignId', 'deleteCampaign'],
  ['POST', '/api/workspaces/:workspaceId/campaigns/:campaignId/status', 'setCampaignStatus'],
  ['PUT', '/api/workspaces/:workspaceId/campaigns/:campaignId/automation', 'setCampaignAutomation'],
  ['PUT', '/api/workspaces/:workspaceId/campaigns/:campaignId/cvs', 'setCampaignCvs'],
  ['POST', '/api/workspaces/:workspaceId/campaigns/:campaignId/context', 'addCampaignContext'],
  [
    'PATCH',
    '/api/workspaces/:workspaceId/campaigns/:campaignId/context/:entryId',
    'updateCampaignContext',
  ],
  [
    'DELETE',
    '/api/workspaces/:workspaceId/campaigns/:campaignId/context/:entryId',
    'deleteCampaignContext',
  ],
  [
    'POST',
    '/api/workspaces/:workspaceId/campaigns/:campaignId/context/:entryId/confirm',
    'confirmCampaignContext',
  ],
  ['POST', '/api/workspaces/:workspaceId/campaigns/:campaignId/facts', 'addCampaignFact'],
  ['PATCH', '/api/workspaces/:workspaceId/campaigns/:campaignId/facts/:factId', 'editCampaignFact'],
  [
    'DELETE',
    '/api/workspaces/:workspaceId/campaigns/:campaignId/facts/:factId',
    'deleteCampaignFact',
  ],
  [
    'POST',
    '/api/workspaces/:workspaceId/campaigns/:campaignId/facts/:factId/promote',
    'promoteCampaignFact',
  ],
  // Opportunities (M8)
  [
    'GET',
    '/api/workspaces/:workspaceId/campaigns/:campaignId/opportunities',
    'listCampaignOpportunities',
  ],
  [
    'POST',
    '/api/workspaces/:workspaceId/campaigns/:campaignId/opportunities/discover',
    'requestOpportunityDiscovery',
  ],
  [
    'POST',
    '/api/workspaces/:workspaceId/opportunities/:opportunityId/status',
    'setOpportunityStatus',
  ],
  // Applications and approvals (M9)
  ['GET', '/api/workspaces/:workspaceId/applications', 'listApplications'],
  ['GET', '/api/workspaces/:workspaceId/approvals', 'listApprovals'],
  ['POST', '/api/workspaces/:workspaceId/campaigns/:campaignId/applications', 'createApplication'],
  ['GET', '/api/workspaces/:workspaceId/applications/:applicationId', 'getApplication'],
  ['PATCH', '/api/workspaces/:workspaceId/applications/:applicationId', 'updateApplication'],
  ['PUT', '/api/workspaces/:workspaceId/applications/:applicationId/cv', 'setApplicationCv'],
  [
    'POST',
    '/api/workspaces/:workspaceId/applications/:applicationId/documents/generate',
    'generateApplicationDocument',
  ],
  [
    'POST',
    '/api/workspaces/:workspaceId/applications/:applicationId/documents',
    'saveApplicationDocument',
  ],
  [
    'POST',
    '/api/workspaces/:workspaceId/applications/:applicationId/approvals',
    'requestApplicationApproval',
  ],
  ['POST', '/api/workspaces/:workspaceId/applications/:applicationId/stage', 'setApplicationStage'],
  ['POST', '/api/workspaces/:workspaceId/approvals/:approvalId/decision', 'decideApproval'],
  ['POST', '/api/workspaces/:workspaceId/approvals/:approvalId/cancel', 'cancelApproval'],
  // Integrations and follow-ups (M10). The callback is Google's redirect target (no bearer).
  ['GET', '/api/integrations/gmail/callback', 'gmailCallback'],
  ['GET', '/api/workspaces/:workspaceId/integrations', 'getIntegrations'],
  ['POST', '/api/workspaces/:workspaceId/integrations/gmail/connect', 'connectGmail'],
  ['POST', '/api/workspaces/:workspaceId/integrations/gmail/disconnect', 'disconnectGmail'],
  [
    'POST',
    '/api/workspaces/:workspaceId/applications/:applicationId/follow-ups',
    'scheduleFollowUp',
  ],
  ['POST', '/api/workspaces/:workspaceId/follow-ups/:followUpId/cancel', 'cancelFollowUp'],
  // Central agent and Activity (M6, M7)
  ['GET', '/api/workspaces/:workspaceId/agent/status', 'agentStatus'],
  ['GET', '/api/workspaces/:workspaceId/agent/executions', 'listAgentExecutions'],
  ['GET', '/api/workspaces/:workspaceId/agent/conversations', 'listConversations'],
  ['POST', '/api/workspaces/:workspaceId/agent/conversations', 'createConversation'],
  ['GET', '/api/workspaces/:workspaceId/agent/conversations/:conversationId', 'getConversation'],
  [
    'PATCH',
    '/api/workspaces/:workspaceId/agent/conversations/:conversationId',
    'renameConversation',
  ],
  [
    'DELETE',
    '/api/workspaces/:workspaceId/agent/conversations/:conversationId',
    'deleteConversation',
  ],
  [
    'POST',
    '/api/workspaces/:workspaceId/agent/conversations/:conversationId/messages',
    'postAgentMessage',
  ],
  [
    'POST',
    '/api/workspaces/:workspaceId/agent/conversations/:conversationId/messages/stream',
    'streamAgentMessage',
  ],
  [
    'POST',
    '/api/workspaces/:workspaceId/agent/conversations/:conversationId/cancel',
    'cancelAgentTurn',
  ],
  // Personal assistant: briefing, memory, confirmable actions
  ['GET', '/api/workspaces/:workspaceId/agent/briefing', 'getAgentBriefing'],
  ['GET', '/api/workspaces/:workspaceId/agent/memories', 'listAgentMemories'],
  // One-flow phase 4: Workspace Settings → Outreach (daily email cap).
  ['GET', '/api/workspaces/:workspaceId/outreach-settings', 'getOutreachSettings'],
  ['PATCH', '/api/workspaces/:workspaceId/outreach-settings', 'updateOutreachSettings'],
  ['POST', '/api/workspaces/:workspaceId/agent/memories', 'addAgentMemory'],
  ['DELETE', '/api/workspaces/:workspaceId/agent/memories', 'clearAgentMemories'],
  ['DELETE', '/api/workspaces/:workspaceId/agent/memories/:memoryId', 'deleteAgentMemory'],
  ['POST', '/api/workspaces/:workspaceId/agent/actions/:actionId/confirm', 'confirmAgentAction'],
  ['POST', '/api/workspaces/:workspaceId/agent/actions/:actionId/cancel', 'cancelAgentAction'],
  [
    'POST',
    '/api/workspaces/:workspaceId/agent/conversations/:conversationId/clarifications/:clarificationId/answer',
    'answerClarification',
  ],
  [
    'POST',
    '/api/workspaces/:workspaceId/agent/conversations/:conversationId/clarifications/:clarificationId/dismiss',
    'dismissClarification',
  ],
];

interface CompiledRoute {
  method: HttpMethod;
  segments: string[];
  literals: number;
  handler: RouteHandler;
}

function compile(method: HttpMethod, pattern: string, handler: RouteHandler): CompiledRoute {
  const segments = pattern.split('/').filter(Boolean);
  return {
    method,
    segments,
    literals: segments.filter((s) => !s.startsWith(':')).length,
    handler,
  };
}

function match(route: CompiledRoute, parts: string[]): RouteParams | null {
  if (route.segments.length !== parts.length) return null;
  const params: RouteParams = {};
  for (let i = 0; i < parts.length; i++) {
    const seg = route.segments[i]!;
    const part = parts[i]!;
    if (seg.startsWith(':')) params[seg.slice(1)] = part;
    else if (seg !== part) return null;
  }
  return params;
}

function splitPath(pathname: string): string[] | null {
  try {
    return pathname
      .split('/')
      .filter(Boolean)
      .map((p) => decodeURIComponent(p));
  } catch {
    return null; // malformed percent-encoding
  }
}

export interface RouterOptions {
  services: ApiServices;
  routes: Routes;
  health?: HealthDeps;
}

/** Request → Response for every API path, `/health`, `/api/health` and `/api/health/live`. */
export function createRouter({ services, routes, health }: RouterOptions): RouteHandler {
  const log = () => services.logger();
  const compiled: CompiledRoute[] = API_ROUTES.map(([method, pattern, name]) =>
    compile(method, pattern, routes[name] as RouteHandler),
  );
  if (health) {
    const report = createApiRoute(log, ({ logger }) => buildHealthReport(health, logger));
    const live = createApiRoute(log, async () => ({ data: { status: 'up' as const } }));
    compiled.push(compile('GET', '/health', report));
    compiled.push(compile('GET', '/api/health', report));
    compiled.push(compile('GET', '/api/health/live', live));
  }
  const notFound = createApiRoute(log, async () => {
    throw new NotFoundError('No API route matches this path.');
  });

  return async (request) => {
    const url = new URL(request.url);
    const parts = splitPath(url.pathname);
    if (!parts) return notFound(request);
    const method = request.method.toUpperCase() === 'HEAD' ? 'GET' : request.method.toUpperCase();

    let best: { route: CompiledRoute; params: RouteParams } | null = null;
    const allowed = new Set<string>();
    for (const route of compiled) {
      const params = match(route, parts);
      if (!params) continue;
      allowed.add(route.method);
      if (route.method !== method) continue;
      if (!best || route.literals > best.route.literals) best = { route, params };
    }
    if (best) return best.route.handler(request, { params: Promise.resolve(best.params) });
    if (allowed.size > 0) {
      const methods = [...allowed].sort().join(', ');
      const refuse = createApiRoute(log, async () => {
        throw new MethodNotAllowedError(methods);
      });
      const response = await refuse(request);
      response.headers.set('allow', methods);
      return response;
    }
    return notFound(request);
  };
}
