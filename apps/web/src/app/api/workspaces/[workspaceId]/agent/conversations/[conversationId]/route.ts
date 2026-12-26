import { routes } from '@/lib/server/default-routes';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/** GET — messages, questions, suggestions and assessment. PATCH — rename. DELETE — delete. */
export const GET = routes.getConversation;
export const PATCH = routes.renameConversation;
export const DELETE = routes.deleteConversation;
