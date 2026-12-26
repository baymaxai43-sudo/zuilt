import { routes } from '@/lib/server/default-routes';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/** PATCH — edit a campaign fact. DELETE — remove it. */
export const PATCH = routes.editCampaignFact;
export const DELETE = routes.deleteCampaignFact;
