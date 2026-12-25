import { routes } from '@/lib/server/default-routes';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/** POST /api/workspaces/active — switch the active workspace (membership-checked). */
export const POST = routes.switchWorkspace;
