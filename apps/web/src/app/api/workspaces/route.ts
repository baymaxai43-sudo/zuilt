import { routes } from '@/lib/server/default-routes';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/** GET /api/workspaces — my workspaces. POST /api/workspaces — create one (caller becomes owner). */
export const GET = routes.listWorkspaces;
export const POST = routes.createWorkspace;
