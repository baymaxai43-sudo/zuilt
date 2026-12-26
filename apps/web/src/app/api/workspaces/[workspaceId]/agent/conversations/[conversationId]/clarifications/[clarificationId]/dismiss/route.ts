import { routes } from '@/lib/server/default-routes';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/** POST — skip a question in this conversation. */
export const POST = routes.dismissClarification;
