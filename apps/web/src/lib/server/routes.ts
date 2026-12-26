import { z } from 'zod';
import type { ServerEnv } from '@zuilt/config';
import { NotFoundError } from '@zuilt/errors';
import {
  acceptInvitation,
  acceptInvitationInput,
  changeMemberRole,
  changeMemberRoleInput,
  deleteWorkspace,
  deleteWorkspaceInput,
  emptyInput,
  getWorkspaceDetails,
  leaveWorkspace,
  listMembers,
  permissionsFor,
  removeMember,
  renameWorkspace,
  renameWorkspaceInput,
  switchWorkspaceInput,
  transferOwnership,
  transferOwnershipInput,
  createInvitation,
  createInvitationInput,
  createWorkspace,
  createWorkspaceInput,
  cvStepInput,
  emailSchema,
  getAccountState,
  listMemberships,
  listMyInvitations,
  listOpenInvitations,
  previewInvitation,
  requireMembership,
  revokeInvitation,
  finishCvOnboarding,
  uuidParam,
  type Membership,
} from '@zuilt/workspaces';
import { createApiRoute, readJson, type ApiContext, type RouteParams } from '@/lib/api/handler';
import { safeNextPath } from '@/lib/auth/redirects';
import { createAgentRoutes } from './agent-routes';
import { createCampaignRoutes } from './campaign-routes';
import { createIdentityRoutes } from './identity-routes';
import { createOpportunityRoutes } from './opportunity-routes';
import type { WebServices } from './services';
import {
  ACTIVE_WORKSPACE_COOKIE,
  clearActiveWorkspaceCookie,
  requireUser,
  resolveActiveWorkspace,
  setActiveWorkspaceCookie,
} from './session';

/**
 * Route handler factories. `app/api/**\/route.ts` files bind them to the default
 * services; tests bind them to an in-memory auth gateway and a throwaway database.
 *
 * Rules every handler follows:
 *  - identity comes only from the verified session (requireUser);
 *  - workspace-scoped handlers call requireMembership (server-side, under RLS)
 *    before doing anything else, and the database re-checks via RLS/private.*;
 *  - bodies are JSON, validated with zod; unknown fields are rejected.
 */

const passwordSchema = z
  .string({ error: 'Enter a password' })
  .min(8, 'Use at least 8 characters')
  .max(72, 'Use at most 72 characters');

export const registerInput = z
  .object({
    email: emailSchema,
    password: passwordSchema,
    displayName: z.string().trim().min(1).max(80).optional(),
    next: z.string().max(512).optional(),
  })
  .strict();

export const loginInput = z
  .object({
    email: emailSchema,
    password: z.string().min(1, 'Enter your password').max(72),
    next: z.string().max(512).optional(),
  })
  .strict();

const previewInput = z.object({ token: z.string().min(1).max(128) }).strict();

function idParam(value: string | string[] | undefined): string {
  const parsed = uuidParam.safeParse(value);
  // A malformed id is indistinguishable from an unknown one.
  if (!parsed.success) throw new NotFoundError();
  return parsed.data;
}

function invitationUrl(appUrl: string, token: string): string {
  return new URL(`/invite/${token}`, appUrl).toString();
}

/**
 * After leaving or deleting a workspace: if it was the active one, move the
 * active-workspace cookie to the next remaining membership (or clear it).
 */
function switchAway(
  ctx: ApiContext<RouteParams>,
  remaining: Membership[],
  goneWorkspaceId: string,
  env: ServerEnv,
): { activeWorkspaceId: string | null } {
  const preferred = ctx.cookies.get(ACTIVE_WORKSPACE_COOKIE);
  const keep = preferred && preferred !== goneWorkspaceId ? preferred : undefined;
  const next = resolveActiveWorkspace(remaining, keep);
  if (next) setActiveWorkspaceCookie(ctx.cookies, next.workspaceId, env);
  else clearActiveWorkspaceCookie(ctx.cookies);
  return { activeWorkspaceId: next?.workspaceId ?? null };
}

export function createRoutes(services: WebServices) {
  const log = () => services.logger();
  const origins = () => [new URL(services.env().APP_URL).origin];
  const route = <T, P extends RouteParams = RouteParams>(
    handler: (ctx: ApiContext<P>) => Promise<{ data: T; status?: number }>,
    options: { logPath?: boolean } = {},
  ) => createApiRoute<T, P>(log, handler, { allowedOrigins: origins, ...options });

  const authed = <P extends RouteParams>(ctx: ApiContext<P>) =>
    requireUser(services.auth(ctx.cookies));

  return {
    // ---- M4: professional identity, CV library, portfolio (identity-routes.ts) ----
    ...createIdentityRoutes(services),
    // ---- M5: campaigns (campaign-routes.ts) ----
    ...createCampaignRoutes(services),
    // ---- M6: central agent (agent-routes.ts) ----
    ...createAgentRoutes(services),
    ...createOpportunityRoutes(services),

    // ---- Authentication ------------------------------------------------------
    register: route(async (ctx) => {
      const input = await readJson(ctx.request, registerInput);
      const env = services.env();
      const next = safeNextPath(input.next);
      const callback = new URL('/auth/callback', env.APP_URL);
      callback.searchParams.set('next', next);
      const result = await services.auth(ctx.cookies).signUp({
        email: input.email,
        password: input.password,
        displayName: input.displayName,
        emailRedirectTo: callback.toString(),
      });
      // Same answer whether or not the address already had an account (Supabase
      // returns an obfuscated user when confirmations are on), so no enumeration.
      return {
        status: 201,
        data: { status: result.hasSession ? 'signed_in' : 'confirmation_required', next },
      };
    }),

    login: route(async (ctx) => {
      const input = await readJson(ctx.request, loginInput);
      const user = await services
        .auth(ctx.cookies)
        .signInWithPassword({ email: input.email, password: input.password });
      return {
        data: { user: { id: user.id, email: user.email }, next: safeNextPath(input.next) },
      };
    }),

    logout: route(async (ctx) => {
      await services.auth(ctx.cookies).signOut();
      clearActiveWorkspaceCookie(ctx.cookies);
      return { data: { signedOut: true } };
    }),

    // ---- Current user ----------------------------------------------------------
    me: route(async (ctx) => {
      const { user, actor } = await authed(ctx);
      const account = await getAccountState(services.sql(), actor);
      const active = resolveActiveWorkspace(
        account.memberships,
        ctx.cookies.get(ACTIVE_WORKSPACE_COOKIE),
      );
      return {
        data: {
          user: { ...account.user, emailConfirmed: user.emailConfirmed },
          onboarding: account.onboarding,
          memberships: account.memberships,
          activeWorkspaceId: active?.workspaceId ?? null,
          needsWorkspace: account.needsWorkspace,
          needsOnboarding: account.needsOnboarding,
        },
      };
    }),

    myInvitations: route(async (ctx) => {
      const { actor } = await authed(ctx);
      return { data: { invitations: await listMyInvitations(services.sql(), actor) } };
    }),

    // ---- Workspaces ------------------------------------------------------------
    listWorkspaces: route(async (ctx) => {
      const { actor } = await authed(ctx);
      const memberships = await listMemberships(services.sql(), actor);
      const active = resolveActiveWorkspace(memberships, ctx.cookies.get(ACTIVE_WORKSPACE_COOKIE));
      return { data: { workspaces: memberships, activeWorkspaceId: active?.workspaceId ?? null } };
    }),

    createWorkspace: route(async (ctx) => {
      const { actor } = await authed(ctx);
      const input = await readJson(ctx.request, createWorkspaceInput);
      const workspace = await createWorkspace(services.sql(), actor, input);
      setActiveWorkspaceCookie(ctx.cookies, workspace.workspaceId, services.env());
      ctx.logger.info('workspace created', { workspaceId: workspace.workspaceId });
      return { status: 201, data: { workspace } };
    }),

    getWorkspace: route<unknown, { workspaceId: string }>(async (ctx) => {
      const { actor } = await authed(ctx);
      const workspaceId = idParam(ctx.params.workspaceId);
      const sql = services.sql();
      const workspace = await requireMembership(sql, actor, workspaceId);
      const details = await getWorkspaceDetails(sql, actor, workspaceId);
      return {
        data: {
          workspace,
          details: { createdAt: details.createdAt, updatedAt: details.updatedAt },
          permissions: permissionsFor(workspace.role),
        },
      };
    }),

    // ---- Workspace management (M3) ---------------------------------------------
    switchWorkspace: route(async (ctx) => {
      const { actor } = await authed(ctx);
      const { workspaceId } = await readJson(ctx.request, switchWorkspaceInput);
      // Membership is checked under RLS; a non-member gets 404 and the cookie is untouched.
      const workspace = await requireMembership(services.sql(), actor, workspaceId);
      setActiveWorkspaceCookie(ctx.cookies, workspace.workspaceId, services.env());
      return { data: { workspace, activeWorkspaceId: workspace.workspaceId } };
    }),

    updateWorkspace: route<unknown, { workspaceId: string }>(async (ctx) => {
      const { actor } = await authed(ctx);
      const workspaceId = idParam(ctx.params.workspaceId);
      const sql = services.sql();
      await requireMembership(sql, actor, workspaceId, ['owner', 'admin']);
      const input = await readJson(ctx.request, renameWorkspaceInput);
      const details = await renameWorkspace(sql, actor, workspaceId, input);
      ctx.logger.info('workspace renamed', { workspaceId });
      return { data: { workspace: await requireMembership(sql, actor, workspaceId), details } };
    }),

    deleteWorkspace: route<unknown, { workspaceId: string }>(async (ctx) => {
      const { actor } = await authed(ctx);
      const workspaceId = idParam(ctx.params.workspaceId);
      const sql = services.sql();
      await requireMembership(sql, actor, workspaceId, ['owner']);
      const input = await readJson(ctx.request, deleteWorkspaceInput);
      await deleteWorkspace(sql, actor, workspaceId, input);
      ctx.logger.info('workspace deleted', { workspaceId });
      const remaining = await listMemberships(sql, actor);
      return {
        data: { deleted: true, ...switchAway(ctx, remaining, workspaceId, services.env()) },
      };
    }),

    listMembers: route<unknown, { workspaceId: string }>(async (ctx) => {
      const { actor } = await authed(ctx);
      const workspaceId = idParam(ctx.params.workspaceId);
      // listMembers runs requireMembership (any role) first.
      return { data: { members: await listMembers(services.sql(), actor, workspaceId) } };
    }),

    updateMember: route<unknown, { workspaceId: string; userId: string }>(async (ctx) => {
      const { actor } = await authed(ctx);
      const workspaceId = idParam(ctx.params.workspaceId);
      const userId = idParam(ctx.params.userId);
      const sql = services.sql();
      await requireMembership(sql, actor, workspaceId, ['owner', 'admin']);
      const input = await readJson(ctx.request, changeMemberRoleInput);
      const member = await changeMemberRole(sql, actor, workspaceId, userId, input);
      ctx.logger.info('member role changed', { workspaceId, userId, role: member.role });
      return { data: { member } };
    }),

    removeMember: route<unknown, { workspaceId: string; userId: string }>(async (ctx) => {
      const { actor } = await authed(ctx);
      const workspaceId = idParam(ctx.params.workspaceId);
      const userId = idParam(ctx.params.userId);
      await removeMember(services.sql(), actor, workspaceId, userId);
      ctx.logger.info('member removed', { workspaceId, userId });
      return { data: { removed: true } };
    }),

    leaveWorkspace: route<unknown, { workspaceId: string }>(async (ctx) => {
      const { actor } = await authed(ctx);
      const workspaceId = idParam(ctx.params.workspaceId);
      const sql = services.sql();
      await requireMembership(sql, actor, workspaceId);
      await readJson(ctx.request, emptyInput);
      await leaveWorkspace(sql, actor, workspaceId);
      ctx.logger.info('member left workspace', { workspaceId });
      const remaining = await listMemberships(sql, actor);
      return { data: { left: true, ...switchAway(ctx, remaining, workspaceId, services.env()) } };
    }),

    transferOwnership: route<unknown, { workspaceId: string }>(async (ctx) => {
      const { actor } = await authed(ctx);
      const workspaceId = idParam(ctx.params.workspaceId);
      const sql = services.sql();
      await requireMembership(sql, actor, workspaceId, ['owner']);
      const input = await readJson(ctx.request, transferOwnershipInput);
      const members = await transferOwnership(sql, actor, workspaceId, input);
      ctx.logger.info('workspace ownership transferred', { workspaceId, to: input.userId });
      return { data: { members } };
    }),

    listInvitations: route<unknown, { workspaceId: string }>(async (ctx) => {
      const { actor } = await authed(ctx);
      const workspaceId = idParam(ctx.params.workspaceId);
      // listOpenInvitations runs requireMembership(owner|admin) first.
      return {
        data: { invitations: await listOpenInvitations(services.sql(), actor, workspaceId) },
      };
    }),

    createInvitation: route<unknown, { workspaceId: string }>(async (ctx) => {
      const { actor } = await authed(ctx);
      const workspaceId = idParam(ctx.params.workspaceId);
      const sql = services.sql();
      await requireMembership(sql, actor, workspaceId, ['owner', 'admin']);
      const input = await readJson(ctx.request, createInvitationInput);
      const { token, ...invitation } = await createInvitation(sql, actor, workspaceId, input);
      ctx.logger.info('invitation created', { workspaceId, invitationId: invitation.id });
      return {
        status: 201,
        data: {
          invitation,
          // Shown once to the inviter. Email delivery arrives with integrations (M10).
          inviteUrl: invitationUrl(services.env().APP_URL, token),
        },
      };
    }),

    revokeInvitation: route<unknown, { workspaceId: string; invitationId: string }>(async (ctx) => {
      const { actor } = await authed(ctx);
      const workspaceId = idParam(ctx.params.workspaceId);
      const invitationId = idParam(ctx.params.invitationId);
      await revokeInvitation(services.sql(), actor, workspaceId, invitationId);
      return { data: { revoked: true } };
    }),

    // ---- Invitations (invitee side) -------------------------------------------
    // Token travels in the JSON body (never the URL), so it does not reach access logs.
    previewInvitation: route(async (ctx) => {
      const { token } = await readJson(ctx.request, previewInput);
      return { data: { invitation: await previewInvitation(services.sql(), token) } };
    }),

    acceptInvitation: route(async (ctx) => {
      const { actor } = await authed(ctx);
      const input = await readJson(ctx.request, acceptInvitationInput);
      const workspace = await acceptInvitation(services.sql(), actor, input);
      setActiveWorkspaceCookie(ctx.cookies, workspace.workspaceId, services.env());
      ctx.logger.info('invitation accepted', { workspaceId: workspace.workspaceId });
      return { data: { workspace } };
    }),

    // ---- Onboarding ------------------------------------------------------------
    onboardingCv: route(async (ctx) => {
      const { actor } = await authed(ctx);
      const { action } = await readJson(ctx.request, cvStepInput);
      const account = await finishCvOnboarding(services.sql(), actor, action);
      return {
        data: { onboarding: account.onboarding, needsOnboarding: account.needsOnboarding },
      };
    }),
  };
}

export type Routes = ReturnType<typeof createRoutes>;
