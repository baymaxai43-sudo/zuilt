import { routes } from '@/lib/server/default-routes';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/** GET — one CV. PATCH — rename / describe / roles. DELETE — delete with all versions. */
export const GET = routes.getCv;
export const PATCH = routes.updateCv;
export const DELETE = routes.deleteCv;
