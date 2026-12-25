import { routes } from '@/lib/server/default-routes';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/** GET — the workspace's CV library with versions and capabilities. */
export const GET = routes.listCvs;
