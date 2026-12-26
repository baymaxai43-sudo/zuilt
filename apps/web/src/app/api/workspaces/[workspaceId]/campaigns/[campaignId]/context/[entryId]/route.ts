import { routes } from '@/lib/server/default-routes';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/** PATCH — edit a context record. DELETE — remove it. */
export const PATCH = routes.updateCampaignContext;
export const DELETE = routes.deleteCampaignContext;
