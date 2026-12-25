import { routes } from '@/lib/server/default-routes';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/** PATCH — change a member's role (owner/admin). DELETE — remove a member (owner/admin). */
export const PATCH = routes.updateMember;
export const DELETE = routes.removeMember;
