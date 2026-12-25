import 'server-only';
import { cache } from 'react';
import type { Route } from 'next';
import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import { ConfigError } from '@zuilt/errors';
import { getAccountState, type AccountState, type Membership } from '@zuilt/workspaces';
import { loginPath } from '@/lib/auth/redirects';
import type { SessionUser } from '@/lib/auth/types';
import type { CookieAdapter } from '@/lib/http/cookies';
import { defaultServices } from './services';
import { ACTIVE_WORKSPACE_COOKIE, resolveActiveWorkspace, toActor } from './session';

/**
 * Server Component access to the signed-in user ("viewer"). Every protected page
 * calls one of the require* helpers, so access is checked server-side on each
 * render; the proxy's redirect is only a fast path.
 */

export type Viewer =
  | { status: 'not_configured' }
  | { status: 'signed_out' }
  | {
      status: 'signed_in';
      user: SessionUser;
      account: AccountState;
      active: Membership | null;
    };

export type SignedInViewer = Extract<Viewer, { status: 'signed_in' }>;

/** Cookie adapter for Server Components: reads work; writes are ignored (the proxy refreshes). */
async function serverComponentCookies(): Promise<{
  adapter: CookieAdapter;
  get: (n: string) => string | undefined;
}> {
  const store = await cookies();
  return {
    get: (name) => store.get(name)?.value,
    adapter: {
      getAll: () => store.getAll().map(({ name, value }) => ({ name, value })),
      setAll: (list) => {
        try {
          for (const c of list)
            store.set(c.name, c.value, c.options as Parameters<typeof store.set>[2]);
        } catch {
          // Server Components cannot set cookies; proxy.ts refreshes the session.
        }
      },
    },
  };
}

export const getViewer = cache(async (): Promise<Viewer> => {
  const { adapter, get } = await serverComponentCookies();
  let gateway;
  try {
    gateway = defaultServices.auth(adapter);
  } catch (error) {
    if (error instanceof ConfigError) return { status: 'not_configured' };
    throw error;
  }
  const user = await gateway.getUser();
  if (!user) return { status: 'signed_out' };
  const account = await getAccountState(defaultServices.sql(), toActor(user));
  return {
    status: 'signed_in',
    user,
    account,
    active: resolveActiveWorkspace(account.memberships, get(ACTIVE_WORKSPACE_COOKIE)),
  };
});

/** Signed in (any onboarding state) or redirect to /login?next=<path>. */
export async function requireSignedIn(currentPath: string): Promise<SignedInViewer> {
  const viewer = await getViewer();
  if (viewer.status !== 'signed_in') redirect(loginPath(currentPath) as Route);
  return viewer;
}

/** Signed in, member of a workspace and onboarded; otherwise redirected to the right step. */
export async function requireAppViewer(
  currentPath: string,
): Promise<SignedInViewer & { active: Membership }> {
  const viewer = await requireSignedIn(currentPath);
  if (viewer.account.needsWorkspace || !viewer.active) redirect('/onboarding/workspace');
  if (viewer.account.needsOnboarding) redirect('/onboarding/cv');
  return viewer as SignedInViewer & { active: Membership };
}

/** Where a signed-in user belongs right now. */
export function nextStepFor(
  viewer: SignedInViewer,
): '/onboarding/workspace' | '/onboarding/cv' | '/app' {
  if (viewer.account.needsWorkspace) return '/onboarding/workspace';
  if (viewer.account.needsOnboarding) return '/onboarding/cv';
  return '/app';
}
