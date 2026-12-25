import { routes } from '@/lib/server/default-routes';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/** POST /api/onboarding/cv — onboarding CV step; M2 supports { "action": "skip" }. */
export const POST = routes.onboardingCv;
