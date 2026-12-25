import type { ServerEnv } from '@zuilt/config';
import type { UserActor } from '@zuilt/db';
import { UnauthenticatedError } from '@zuilt/errors';
import type { Membership } from '@zuilt/workspaces';
import type { AuthGateway, SessionUser } from '@/lib/auth/types';
import type { CookieJar } from '@/lib/http/cookies';

/** Server-side session and active-workspace helpers shared by routes and pages. */

export interface AuthenticatedRequest {
  user: SessionUser;
  actor: UserActor;
}

export function toActor(user: SessionUser): UserActor {
  return { userId: user.id, email: user.email };
}

/** Resolve the verified session user or throw UNAUTHENTICATED (401). */
export async function requireUser(gateway: AuthGateway): Promise<AuthenticatedRequest> {
  const user = await gateway.getUser();
  if (!user) throw new UnauthenticatedError();
  return { user, actor: toActor(user) };
}

/**
 * The workspace the UI shows. M2 remembers the last created/joined workspace in an
 * httpOnly cookie; M3's switcher writes the same cookie. The cookie is only a
 * preference: it is honoured only if the user is still a member (checked against
 * memberships loaded under RLS), otherwise the oldest membership is used.
 */
export const ACTIVE_WORKSPACE_COOKIE = 'zuilt_active_workspace';

export function resolveActiveWorkspace(
  memberships: Membership[],
  preferredId: string | undefined,
): Membership | null {
  return memberships.find((m) => m.workspaceId === preferredId) ?? memberships[0] ?? null;
}

export function setActiveWorkspaceCookie(jar: CookieJar, workspaceId: string, env: ServerEnv) {
  jar.set(ACTIVE_WORKSPACE_COOKIE, workspaceId, {
    path: '/',
    httpOnly: true,
    sameSite: 'lax',
    secure: env.APP_URL.startsWith('https://'),
    maxAge: 60 * 60 * 24 * 365,
  });
}

export function clearActiveWorkspaceCookie(jar: CookieJar) {
  jar.set(ACTIVE_WORKSPACE_COOKIE, '', { path: '/', maxAge: 0 });
}
