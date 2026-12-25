import { routes } from '@/lib/server/default-routes';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/** POST /api/invitations/accept — join a workspace by link token or invitation id. */
export const POST = routes.acceptInvitation;
