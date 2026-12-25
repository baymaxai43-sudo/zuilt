import { routes } from '@/lib/server/default-routes';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';
export const maxDuration = 120;

/** POST — structure the version's text into suggested facts (Gemini). */
export const POST = routes.extractCvVersion;
