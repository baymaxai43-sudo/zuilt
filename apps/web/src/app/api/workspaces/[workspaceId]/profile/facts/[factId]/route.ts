import { routes } from '@/lib/server/default-routes';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/** PATCH — correct a fact (AI-extracted → user_verified). DELETE — remove it. */
export const PATCH = routes.editFact;
export const DELETE = routes.deleteFact;
