import { routes } from '@/lib/server/default-routes';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/** POST — send a message; the assistant answers (AI, rate limited) or says it is not configured. */
export const POST = routes.postAgentMessage;
