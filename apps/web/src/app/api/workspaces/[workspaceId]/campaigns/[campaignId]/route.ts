import { routes } from '@/lib/server/default-routes';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/** GET — campaign with context, facts and reusable identity data. PATCH — edit. DELETE — delete (not while active; body { confirmName }). */
export const GET = routes.getCampaign;
export const PATCH = routes.updateCampaign;
export const DELETE = routes.deleteCampaign;
