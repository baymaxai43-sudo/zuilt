import { routes } from '@/lib/server/default-routes';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/** POST — queue a discovery run for the campaign (rate limited). */
export const POST = routes.requestOpportunityDiscovery;
