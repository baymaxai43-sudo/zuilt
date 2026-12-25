import { routes } from '@/lib/server/default-routes';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/** POST — verify the uploaded file and extract its text. */
export const POST = routes.completeCvUpload;
