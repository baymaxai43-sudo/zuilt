import { routes } from '@/lib/server/default-routes';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/** GET — professional profile (facts, pending suggestions), portfolio, capabilities. */
export const GET = routes.getProfile;
