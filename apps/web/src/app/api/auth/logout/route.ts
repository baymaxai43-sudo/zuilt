import { routes } from '@/lib/server/default-routes';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/** POST /api/auth/logout — end this browser's session and clear cookies. */
export const POST = routes.logout;
