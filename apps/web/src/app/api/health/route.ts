import { createApiRoute } from '@/lib/api/handler';
import { buildHealthReport, defaultHealthDeps } from '@/lib/server/health';
import { serverLogger } from '@/lib/server/runtime';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/** GET /api/health — liveness + database readiness. See docs/api.md. */
export const GET = createApiRoute(serverLogger, ({ logger }) =>
  buildHealthReport(defaultHealthDeps, logger),
);
