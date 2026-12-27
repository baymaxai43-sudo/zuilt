import type { UserActor } from '@zuilt/db';
import { UnauthenticatedError } from '@zuilt/errors';
import type { Membership } from '@zuilt/workspaces';
import type { AuthGateway, SessionUser } from './auth';

/** Request identity and active-workspace helpers shared by every route. */

export interface AuthenticatedRequest {
  user: SessionUser;
  actor: UserActor;
}

export function toActor(user: SessionUser): UserActor {
  return { userId: user.id, email: user.email };
}

/** Resolve the verified bearer-token user or throw UNAUTHENTICATED (401). */
export async function requireUser(gateway: AuthGateway): Promise<AuthenticatedRequest> {
  const user = await gateway.getUser();
  if (!user) throw new UnauthenticatedError();
  return { user, actor: toActor(user) };
}

/**
 * The workspace the UI shows. The web app remembers it in its own httpOnly
 * `zuilt_active_workspace` cookie and sends it to the API as the
 * `x-zuilt-workspace` request header. It is only a preference: it is honoured only if
 * the user is still a member (checked against memberships loaded under RLS), otherwise
 * the oldest membership is used.
 *
 * When a route changes the active workspace (create, switch, accept, leave, delete) it
 * answers with `x-zuilt-active-workspace: <id>` (empty value = cleared), and the web
 * app updates its cookie. The API sets no cookies: it is on another origin and
 * authenticates with bearer tokens only.
 */
export const ACTIVE_WORKSPACE_REQUEST_HEADER = 'x-zuilt-workspace';
export const ACTIVE_WORKSPACE_RESPONSE_HEADER = 'x-zuilt-active-workspace';

const PREFERENCE_PATTERN = /^[0-9a-fA-F-]{36}$/;

export class WorkspaceHint {
  private changed: { id: string | null } | undefined;

  constructor(private readonly preferredId: string | undefined) {}

  static fromRequest(request: Request): WorkspaceHint {
    const raw = request.headers.get(ACTIVE_WORKSPACE_REQUEST_HEADER)?.trim();
    return new WorkspaceHint(raw && PREFERENCE_PATTERN.test(raw) ? raw : undefined);
  }

  /** The caller's preference: the last value set in this request, else the request header. */
  preferred(): string | undefined {
    if (this.changed) return this.changed.id ?? undefined;
    return this.preferredId;
  }

  set(workspaceId: string): void {
    this.changed = { id: workspaceId };
  }

  clear(): void {
    this.changed = { id: null };
  }

  /** The change made in this request, if any (null = cleared). */
  get change(): string | null | undefined {
    return this.changed?.id;
  }

  applyTo(headers: Headers): void {
    if (this.changed) headers.set(ACTIVE_WORKSPACE_RESPONSE_HEADER, this.changed.id ?? '');
  }
}

export function resolveActiveWorkspace(
  memberships: Membership[],
  preferredId: string | undefined,
): Membership | null {
  return memberships.find((m) => m.workspaceId === preferredId) ?? memberships[0] ?? null;
}
