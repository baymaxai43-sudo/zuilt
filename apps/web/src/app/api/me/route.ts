import { routes } from '@/lib/server/default-routes';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/** GET /api/me — the signed-in user, memberships and onboarding state. */
export const GET = routes.me;
