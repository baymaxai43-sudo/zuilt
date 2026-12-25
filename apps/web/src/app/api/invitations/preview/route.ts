import { routes } from '@/lib/server/default-routes';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/** POST /api/invitations/preview — what an invitation link is for (no sign-in needed). */
export const POST = routes.previewInvitation;
