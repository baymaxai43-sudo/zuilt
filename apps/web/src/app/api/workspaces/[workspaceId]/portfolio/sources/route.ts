import { routes } from '@/lib/server/default-routes';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/** GET — portfolio links with suggested/confirmed projects. POST — add a link. */
export const GET = routes.listPortfolio;
export const POST = routes.addPortfolioSource;
