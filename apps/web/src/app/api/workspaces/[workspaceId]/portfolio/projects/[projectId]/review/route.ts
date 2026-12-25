import { routes } from '@/lib/server/default-routes';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/** POST — confirm (optionally corrected) or reject a suggested project. */
export const POST = routes.reviewPortfolioProject;
