/**
 * Authentication boundary. The app talks to Supabase Auth only through this
 * interface, so route handlers and pages can be tested with an in-memory gateway
 * and the provider stays swappable.
 */

export interface SessionUser {
  /** Supabase Auth user id (auth.users.id). */
  id: string;
  email: string | null;
  emailConfirmed: boolean;
}

export interface SignUpInput {
  email: string;
  password: string;
  displayName?: string | undefined;
  /** Where the confirmation email link returns to (our /auth/callback). */
  emailRedirectTo: string;
}

export interface SignUpResult {
  user: SessionUser | null;
  /** True when Supabase returned a session (email confirmation disabled). */
  hasSession: boolean;
}

export type EmailOtpType =
  'signup' | 'invite' | 'magiclink' | 'recovery' | 'email_change' | 'email';

export interface AuthGateway {
  /** The user of the current session, verified with the Auth server; null when signed out. */
  getUser(): Promise<SessionUser | null>;
  /**
   * The current session's access token, for calling Supabase services (Storage) AS
   * the user so their RLS policies apply. Call only after getUser() verified the
   * session; null when signed out. Never sent to the browser or logged.
   */
  getAccessToken(): Promise<string | null>;
  signUp(input: SignUpInput): Promise<SignUpResult>;
  signInWithPassword(input: { email: string; password: string }): Promise<SessionUser>;
  signOut(): Promise<void>;
  /** PKCE: exchange the `code` from an email link for a session (sets cookies). */
  exchangeCodeForSession(code: string): Promise<void>;
  /** Email link with `token_hash` + `type` (Supabase "confirm" template). */
  verifyEmailOtp(tokenHash: string, type: EmailOtpType): Promise<void>;
}
