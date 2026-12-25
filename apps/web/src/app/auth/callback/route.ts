import { createAuthLinkHandlers } from '@/lib/server/auth-links';
import { defaultServices } from '@/lib/server/services';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/** GET /auth/callback — PKCE code exchange for Supabase email links. */
export const GET = createAuthLinkHandlers(defaultServices).callback;
