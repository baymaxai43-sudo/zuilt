import { createServerClient } from '@supabase/ssr';
import type { AuthError, User } from '@supabase/supabase-js';
import { AppError, ConfigError, UnauthenticatedError } from '@zuilt/errors';
import type { WebEnv } from '@zuilt/config';
import type { CookieAdapter } from '@/lib/http/cookies';
import type { AuthGateway, EmailOtpType, SessionUser } from './types';

/**
 * Supabase Auth implementation of AuthGateway, built on @supabase/ssr.
 *
 * Sessions live in Supabase's chunked `sb-<project>-auth-token` cookies (SameSite=Lax),
 * read and written through the request-scoped CookieAdapter. Identity is always
 * established with `auth.getUser()`, which validates the access token with the
 * Auth server; the cookie contents alone are never trusted.
 *
 * Only the public anon key is used. The service-role key is not needed for any M2
 * operation and is deliberately not read here.
 */

export interface SupabaseAuthConfig {
  url: string;
  anonKey: string;
}

export function supabaseAuthConfig(
  env: Pick<WebEnv, 'NEXT_PUBLIC_SUPABASE_URL' | 'NEXT_PUBLIC_SUPABASE_ANON_KEY'>,
): SupabaseAuthConfig {
  if (!env.NEXT_PUBLIC_SUPABASE_URL || !env.NEXT_PUBLIC_SUPABASE_ANON_KEY) {
    throw new ConfigError(
      'Supabase Auth is not configured: set NEXT_PUBLIC_SUPABASE_URL and NEXT_PUBLIC_SUPABASE_ANON_KEY.',
    );
  }
  return { url: env.NEXT_PUBLIC_SUPABASE_URL, anonKey: env.NEXT_PUBLIC_SUPABASE_ANON_KEY };
}

export function toSessionUser(user: User): SessionUser {
  return {
    id: user.id,
    email: user.email ?? null,
    emailConfirmed: Boolean(user.email_confirmed_at),
  };
}

/** Translate Supabase Auth errors into typed, client-safe AppErrors. */
export function fromAuthError(error: AuthError): AppError {
  const code = error.code ?? '';
  switch (code) {
    case 'invalid_credentials':
      return new UnauthenticatedError('Email or password is incorrect.', {
        details: { reason: code },
      });
    case 'email_not_confirmed':
      return new AppError('FORBIDDEN', 'Confirm your email address, then sign in.', {
        details: { reason: code },
      });
    case 'user_already_exists':
    case 'email_exists':
      return new AppError('CONFLICT', 'An account with this email already exists.', {
        details: { reason: 'user_already_exists' },
      });
    case 'weak_password':
      return new AppError('VALIDATION_ERROR', 'Choose a stronger password.', {
        details: { reason: code },
      });
    case 'email_address_invalid':
      return new AppError('VALIDATION_ERROR', 'Enter a valid email address.', {
        details: { reason: code },
      });
    case 'signup_disabled':
      return new AppError('FORBIDDEN', 'New sign-ups are currently closed.', {
        details: { reason: code },
      });
    case 'otp_expired':
    case 'flow_state_expired':
    case 'flow_state_not_found':
    case 'bad_code_verifier':
      return new AppError('BAD_REQUEST', 'This link is invalid or has expired.', {
        details: { reason: 'link_invalid' },
      });
    default:
      break;
  }
  if (error.status === 429 || code.startsWith('over_')) {
    return new AppError('RATE_LIMITED', 'Too many attempts. Please wait a moment and try again.', {
      details: { reason: 'rate_limited' },
    });
  }
  // Network failures, 5xx and anything unexpected: not exposed to clients.
  return new AppError('UPSTREAM_ERROR', undefined, { cause: error, expose: false });
}

export function createSupabaseAuthGateway(
  config: SupabaseAuthConfig,
  cookies: CookieAdapter,
): AuthGateway {
  const client = createServerClient(config.url, config.anonKey, {
    cookies: {
      getAll: () => cookies.getAll(),
      setAll: (toSet, headers) => cookies.setAll(toSet, headers),
    },
  });

  return {
    async getUser() {
      const { data, error } = await client.auth.getUser();
      if (error) {
        // No session, or a token the Auth server rejected: treat as signed out.
        if (error.name === 'AuthSessionMissingError') return null;
        if (typeof error.status === 'number' && error.status >= 400 && error.status < 500) {
          return null;
        }
        throw fromAuthError(error);
      }
      return data.user ? toSessionUser(data.user) : null;
    },

    async getAccessToken() {
      const { data, error } = await client.auth.getSession();
      if (error) return null;
      return data.session?.access_token ?? null;
    },

    async signUp({ email, password, displayName, emailRedirectTo }) {
      const { data, error } = await client.auth.signUp({
        email,
        password,
        options: {
          emailRedirectTo,
          ...(displayName ? { data: { display_name: displayName } } : {}),
        },
      });
      if (error) throw fromAuthError(error);
      return {
        user: data.user ? toSessionUser(data.user) : null,
        hasSession: Boolean(data.session),
      };
    },

    async signInWithPassword({ email, password }) {
      const { data, error } = await client.auth.signInWithPassword({ email, password });
      if (error) throw fromAuthError(error);
      if (!data.user) throw new UnauthenticatedError('Email or password is incorrect.');
      return toSessionUser(data.user);
    },

    async signOut() {
      // Local scope: end this browser's session (cookies are cleared even on error).
      const { error } = await client.auth.signOut({ scope: 'local' });
      if (error && error.name !== 'AuthSessionMissingError') throw fromAuthError(error);
    },

    async exchangeCodeForSession(code) {
      const { error } = await client.auth.exchangeCodeForSession(code);
      if (error) throw fromAuthError(error);
    },

    async verifyEmailOtp(tokenHash: string, type: EmailOtpType) {
      const { error } = await client.auth.verifyOtp({ token_hash: tokenHash, type });
      if (error) throw fromAuthError(error);
    },
  };
}
