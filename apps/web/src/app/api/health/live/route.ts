import { createApiRoute } from '@/lib/api/handler';
import { serverLogger } from '@/lib/server/runtime';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/** GET /api/health/live — liveness only. Never touches the database or env-dependent services. */
export const GET = createApiRoute(serverLogger, async () => ({ data: { status: 'up' as const } }));
