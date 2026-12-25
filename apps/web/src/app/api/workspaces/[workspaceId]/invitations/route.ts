import { routes } from '@/lib/server/default-routes';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/** GET/POST /api/workspaces/:workspaceId/invitations — owners and admins only. */
export const GET = routes.listInvitations;
export const POST = routes.createInvitation;
