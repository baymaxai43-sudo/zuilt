import { routes } from '@/lib/server/default-routes';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/** POST — start an upload (new CV or new version): returns a signed upload URL. */
export const POST = routes.startCvUpload;
