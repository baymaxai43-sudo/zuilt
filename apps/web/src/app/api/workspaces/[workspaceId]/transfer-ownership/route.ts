import { routes } from '@/lib/server/default-routes';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/** POST /api/workspaces/:workspaceId/transfer-ownership — owner hands ownership to a member. */
export const POST = routes.transferOwnership;
