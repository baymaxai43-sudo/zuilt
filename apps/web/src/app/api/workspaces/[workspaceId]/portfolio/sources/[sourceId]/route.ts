import { routes } from '@/lib/server/default-routes';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/** DELETE — remove a portfolio link (owner, admin or the member who added it). */
export const DELETE = routes.deletePortfolioSource;
