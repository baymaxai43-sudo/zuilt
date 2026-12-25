import { routes } from '@/lib/server/default-routes';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/** DELETE /api/workspaces/:workspaceId/invitations/:invitationId — revoke an open invitation. */
export const DELETE = routes.revokeInvitation;
