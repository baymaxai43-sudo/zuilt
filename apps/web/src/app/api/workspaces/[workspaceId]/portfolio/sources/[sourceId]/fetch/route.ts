import { routes } from '@/lib/server/default-routes';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';
export const maxDuration = 120;

/** POST — fetch the page (SSRF-guarded, robots-aware) and extract suggestions. */
export const POST = routes.fetchPortfolioSource;
