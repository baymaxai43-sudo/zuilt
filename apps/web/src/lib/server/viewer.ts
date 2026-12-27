import 'server-only';
import { cache } from 'react';
import type { Route } from 'next';
import { redirect } from 'next/navigation';
import { ConfigError } from '@zuilt/errors';
import type { AccountState, Membership } from '@zuilt/workspaces';
import { loginPath } from '@/lib/auth/redirects';
import type { SessionUser } from '@/lib/auth/types';
import { backendCall, backendSession, errorFromEnvelope } from './backend';

/**
 * Server Component access to the signed-in user ("viewer"), read from the backend API
 * (GET /api/me) with the user's access token. Every protected page calls one of the
 * require* helpers, so access is checked on each render by the API (Supabase token
 * verification, memberships under RLS); the proxy's redirect is only a fast path.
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

/** GET /api/me (see docs/api.md). */
export interface MeResponse {
  user: AccountState['user'] & { emailConfirmed: boolean };
  onboarding: AccountState['onboarding'];
  memberships: Membership[];
  activeWorkspaceId: string | null;
  needsWorkspace: boolean;
  needsOnboarding: boolean;
}

export const getViewer = cache(async (): Promise<Viewer> => {
  let session;
  try {
    session = await backendSession();
  } catch (error) {
    if (error instanceof ConfigError) return { status: 'not_configured' };
    throw error;
  }
  if (!session.token) return { status: 'signed_out' };
  const res = await backendCall<MeResponse>('/api/me', { session });
  if (!res.ok) {
    if (res.error.code === 'UNAUTHENTICATED') return { status: 'signed_out' };
    throw errorFromEnvelope(res);
  }
  const me = res.data;
  return {
    status: 'signed_in',
    user: { id: me.user.id, email: me.user.email, emailConfirmed: me.user.emailConfirmed },
    account: {
      user: { id: me.user.id, email: me.user.email, displayName: me.user.displayName },
      onboarding: me.onboarding,
      memberships: me.memberships,
      needsWorkspace: me.needsWorkspace,
      needsOnboarding: me.needsOnboarding,
    },
    active: me.memberships.find((m) => m.workspaceId === me.activeWorkspaceId) ?? null,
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
