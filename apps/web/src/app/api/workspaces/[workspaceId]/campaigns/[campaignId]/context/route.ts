import { routes } from '@/lib/server/default-routes';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/** POST — add a campaign context record. */
export const POST = routes.addCampaignContext;
