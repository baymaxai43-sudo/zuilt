import { routes } from '@/lib/server/default-routes';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/** POST /api/auth/register — create an account (Supabase Auth). See docs/api.md. */
export const POST = routes.register;
