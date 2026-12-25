import { routes } from '@/lib/server/default-routes';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/** POST — authorise or revoke reuse across campaigns (owner/admin). */
export const POST = routes.setPortfolioReuse;
