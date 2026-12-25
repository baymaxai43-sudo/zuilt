import { routes } from '@/lib/server/default-routes';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/** POST — add a user-provided fact. */
export const POST = routes.addFact;
