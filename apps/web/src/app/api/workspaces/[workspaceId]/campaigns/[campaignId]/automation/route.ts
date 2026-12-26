import { routes } from '@/lib/server/default-routes';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/** PUT — set the automation permission (limited/full: owner or admin). */
export const PUT = routes.setCampaignAutomation;
