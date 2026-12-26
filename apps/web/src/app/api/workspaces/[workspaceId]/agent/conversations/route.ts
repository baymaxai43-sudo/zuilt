import { routes } from '@/lib/server/default-routes';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/** GET — the caller's conversations (?campaignId= to filter). POST — start one. */
export const GET = routes.listConversations;
export const POST = routes.createConversation;
