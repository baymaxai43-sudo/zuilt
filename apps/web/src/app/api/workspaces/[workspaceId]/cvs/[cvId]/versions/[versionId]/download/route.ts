import { routes } from '@/lib/server/default-routes';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/** GET — a 60-second signed download URL for the stored file. */
export const GET = routes.downloadCvVersion;
