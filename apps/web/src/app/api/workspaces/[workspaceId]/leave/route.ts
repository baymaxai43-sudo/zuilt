import { routes } from '@/lib/server/default-routes';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/** POST /api/workspaces/:workspaceId/leave — leave the workspace (not the last owner). */
export const POST = routes.leaveWorkspace;
