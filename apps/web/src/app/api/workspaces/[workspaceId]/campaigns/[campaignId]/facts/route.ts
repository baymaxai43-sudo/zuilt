import { routes } from '@/lib/server/default-routes';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/** POST — add a campaign-scoped fact. */
export const POST = routes.addCampaignFact;
