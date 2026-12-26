import { routes } from '@/lib/server/default-routes';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/** GET — the campaign's opportunities, latest discovery run and company research. */
export const GET = routes.listCampaignOpportunities;
