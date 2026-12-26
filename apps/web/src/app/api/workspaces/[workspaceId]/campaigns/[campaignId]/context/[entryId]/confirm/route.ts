import { routes } from '@/lib/server/default-routes';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/** POST — confirm an assistant suggestion on campaign context as-is. */
export const POST = routes.confirmCampaignContext;
