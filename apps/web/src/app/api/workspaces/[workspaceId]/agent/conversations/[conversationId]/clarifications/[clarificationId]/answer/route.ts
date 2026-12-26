import { routes } from '@/lib/server/default-routes';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/** POST — answer a question; the answer is saved at the conversation's scope. */
export const POST = routes.answerClarification;
