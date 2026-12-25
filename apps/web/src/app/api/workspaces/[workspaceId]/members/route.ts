import { routes } from '@/lib/server/default-routes';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/** GET /api/workspaces/:workspaceId/members — members of the workspace (any member). */
export const GET = routes.listMembers;
