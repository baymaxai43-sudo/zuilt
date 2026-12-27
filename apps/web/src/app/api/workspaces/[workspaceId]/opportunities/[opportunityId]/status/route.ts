import { routes } from '@/lib/server/default-routes';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/** POST — mark an opportunity new, shortlisted or dismissed. */
export const POST = routes.setOpportunityStatus;
