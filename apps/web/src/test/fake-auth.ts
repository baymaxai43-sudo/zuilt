import { AppError, UnauthenticatedError } from '@zuilt/errors';
import type { AuthGateway, SessionUser } from '@/lib/auth/types';
import type { CookieAdapter } from '@/lib/http/cookies';

/**
 * In-memory stand-in for Supabase Auth, for the web app's own route tests (sign-up,
 * sign-in, sign-out). The "session" is an opaque cookie. No database: the web app has
 * none. Test-only; never imported by application code.
 */

export const FAKE_SESSION_COOKIE = 'fake_auth_session';

interface FakeUser extends SessionUser {
  password: string;
}

export class FakeAuth {
  readonly users = new Map<string, FakeUser>();
  private readonly sessions = new Map<string, string>();
  /** Mirrors the Supabase "Confirm email" project setting. */
  requireEmailConfirmation = false;

  /** Mark a user's email confirmed (what clicking the Supabase email link does). */
  confirm(email: string) {
    const user = this.users.get(email.toLowerCase());
    if (!user) throw new Error(`no fake user ${email}`);
    user.emailConfirmed = true;
  }

  gateway = (cookies: CookieAdapter): AuthGateway => {
    const current = () =>
      cookies.getAll().find((c) => c.name === FAKE_SESSION_COOKIE)?.value ?? undefined;
    const startSession = (user: FakeUser) => {
      const sid = crypto.randomUUID();
      this.sessions.set(sid, user.id);
      cookies.setAll([
        {
          name: FAKE_SESSION_COOKIE,
          value: sid,
          options: { httpOnly: true, sameSite: 'lax', path: '/' },
        },
      ]);
    };
    const publicUser = (u: FakeUser): SessionUser => ({
      id: u.id,
      email: u.email,
      emailConfirmed: u.emailConfirmed,
    });

    return {
      getUser: async () => {
        const sid = current();
        const userId = sid ? this.sessions.get(sid) : undefined;
        const user = [...this.users.values()].find((u) => u.id === userId);
        return user ? publicUser(user) : null;
      },
      getAccessToken: async () => {
        const sid = current();
        return sid && this.sessions.has(sid) ? `fake-access-token-${sid}` : null;
      },
      signUp: async ({ email, password }) => {
        const key = email.toLowerCase();
        if (this.users.has(key)) {
          return { user: null, hasSession: false }; // obfuscated, like Supabase
        }
        const confirmed = !this.requireEmailConfirmation;
        const id = crypto.randomUUID();
        const user: FakeUser = { id, email: key, emailConfirmed: confirmed, password };
        this.users.set(key, user);
        if (confirmed) startSession(user);
        return { user: publicUser(user), hasSession: confirmed };
      },
      signInWithPassword: async ({ email, password }) => {
        const user = this.users.get(email.toLowerCase());
        if (!user || user.password !== password) {
          throw new UnauthenticatedError('Email or password is incorrect.');
        }
        if (!user.emailConfirmed) {
          throw new AppError('FORBIDDEN', 'Confirm your email address, then sign in.');
        }
        startSession(user);
        return publicUser(user);
      },
      signOut: async () => {
        const sid = current();
        if (sid) this.sessions.delete(sid);
        cookies.setAll([
          { name: FAKE_SESSION_COOKIE, value: '', options: { maxAge: 0, path: '/' } },
        ]);
      },
      exchangeCodeForSession: async () => {},
      verifyEmailOtp: async () => {},
    };
  };
}
