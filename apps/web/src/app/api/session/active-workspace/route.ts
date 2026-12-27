import { routes } from '@/lib/server/default-routes';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/** POST /api/session/active-workspace — remember the active workspace reported by the API. */
export const POST = routes.setActiveWorkspace;
