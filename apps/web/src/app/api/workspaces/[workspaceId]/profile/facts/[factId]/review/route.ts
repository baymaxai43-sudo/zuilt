import { routes } from '@/lib/server/default-routes';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/** POST — accept or reject an AI-extracted suggestion. */
export const POST = routes.reviewFact;
