import { routes } from '@/lib/server/default-routes';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/** POST — pause / resume / archive / restore. */
export const POST = routes.setCampaignStatus;
