import { routes } from '@/lib/server/default-routes';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/** GET — this member's orchestration activity in the selected workspace. */
export const GET = routes.listAgentExecutions;
