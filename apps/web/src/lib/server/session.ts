import type { WebEnv } from '@zuilt/config';
import type { CookieJar } from '@/lib/http/cookies';

/**
 * The active workspace the UI shows is remembered in an httpOnly cookie on the web
 * origin. It is only a preference: the web app sends it to the backend API as the
 * `x-zuilt-workspace` header, and the API honours it only for a current membership
 * (checked under RLS), otherwise it uses the oldest membership. When an API call
 * changes the active workspace, the API answers with `x-zuilt-active-workspace` and
 * the browser client stores it here through POST /api/session/active-workspace.
 */
export const ACTIVE_WORKSPACE_COOKIE = 'zuilt_active_workspace';
export const ACTIVE_WORKSPACE_REQUEST_HEADER = 'x-zuilt-workspace';
export const ACTIVE_WORKSPACE_RESPONSE_HEADER = 'x-zuilt-active-workspace';

export function setActiveWorkspaceCookie(jar: CookieJar, workspaceId: string, env: WebEnv) {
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
