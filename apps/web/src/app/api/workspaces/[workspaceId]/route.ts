import { routes } from '@/lib/server/default-routes';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/** GET /api/workspaces/:workspaceId — membership-checked workspace summary and permissions. */
export const GET = routes.getWorkspace;
/** PATCH — rename (owner/admin). */
export const PATCH = routes.updateWorkspace;
/** DELETE — delete the workspace (owner, body `{ confirmName }`). */
export const DELETE = routes.deleteWorkspace;
