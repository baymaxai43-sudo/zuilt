import { routes } from '@/lib/server/default-routes';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/** GET /api/me/invitations — open invitations addressed to my confirmed email. */
export const GET = routes.myInvitations;
