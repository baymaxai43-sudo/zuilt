import { routes } from '@/lib/server/default-routes';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/** GET — list campaigns (?filter=current|archived|all). POST — create a campaign. */
export const GET = routes.listCampaigns;
export const POST = routes.createCampaign;
