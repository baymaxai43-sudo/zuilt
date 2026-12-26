import { routes } from '@/lib/server/default-routes';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/** GET — whether the assistant's AI is configured, and the rate limits. */
export const GET = routes.agentStatus;
