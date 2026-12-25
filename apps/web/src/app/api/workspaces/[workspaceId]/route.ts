import { routes } from '@/lib/server/default-routes';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/** GET /api/workspaces/:workspaceId — membership-checked workspace summary. */
export const GET = routes.getWorkspace;
