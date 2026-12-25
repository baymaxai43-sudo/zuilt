import { routes } from '@/lib/server/default-routes';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/** POST /api/auth/login — email + password sign-in; sets the session cookies. */
export const POST = routes.login;
