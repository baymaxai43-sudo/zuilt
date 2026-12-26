import { routes } from '@/lib/server/default-routes';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/** PUT — replace the campaign's CV selection and primary CV. */
export const PUT = routes.setCampaignCvs;
