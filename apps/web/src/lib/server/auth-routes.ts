import { z } from 'zod';
import { emailSchema, uuidParam } from '@zuilt/workspaces/schemas';
import { createApiRoute, readJson, type ApiContext, type RouteParams } from '@/lib/api/handler';
import { safeNextPath } from '@/lib/auth/redirects';
import type { WebServices } from './services';
import { clearActiveWorkspaceCookie, setActiveWorkspaceCookie } from './session';

/**
 * The web app's own API routes. They only manage cookies on the web origin (the
 * Supabase session and the active-workspace preference) and never touch the database;
 * every data route is served by the backend API on Rumpty.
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

export const activeWorkspaceInput = z.object({ workspaceId: uuidParam.nullable() }).strict();

export function createAuthRoutes(services: WebServices) {
  const log = () => services.logger();
  const origins = () => [new URL(services.env().APP_URL).origin];
  const route = <T, P extends RouteParams = RouteParams>(
    handler: (ctx: ApiContext<P>) => Promise<{ data: T; status?: number }>,
  ) => createApiRoute<T, P>(log, handler, { allowedOrigins: origins });

  return {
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

    /**
     * Store the active-workspace preference the backend API reported
     * (x-zuilt-active-workspace). Only a preference: the API re-checks membership on
     * every request, so a stale or foreign id simply falls back to another workspace.
     */
    setActiveWorkspace: route(async (ctx) => {
      const { workspaceId } = await readJson(ctx.request, activeWorkspaceInput);
      if (workspaceId) setActiveWorkspaceCookie(ctx.cookies, workspaceId, services.env());
      else clearActiveWorkspaceCookie(ctx.cookies);
      return { data: { activeWorkspaceId: workspaceId } };
    }),
  };
}

export type AuthRoutes = ReturnType<typeof createAuthRoutes>;
