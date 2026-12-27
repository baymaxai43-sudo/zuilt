import type { Sql } from '@zuilt/db';
import { insertAuthUser } from '@zuilt/db/testing';
import { AppError, UnauthenticatedError } from '@zuilt/errors';
import { bearerToken, type AuthGateway, type SessionUser } from '../auth';
import { TestBrowser } from './browser';

/**
 * In-memory stand-in for Supabase Auth, for API route tests. Sign-up writes to the
 * (shimmed) auth.users table exactly like Supabase does, so the database triggers
 * provision public.users / user_profiles. A "session" is an opaque access token the
 * test client sends as `Authorization: Bearer <token>`, the way the web app does.
 * Test-only; never imported by application code.
 */

interface FakeUser extends SessionUser {
  password: string;
}

export class FakeAuth {
  readonly users = new Map<string, FakeUser>();
  private readonly tokens = new Map<string, string>();
  /** Mirrors the Supabase "Confirm email" project setting. */
  requireEmailConfirmation = false;

  constructor(private readonly sql: () => Sql) {}

  /** Mark a user's email confirmed (what clicking the Supabase email link does). */
  async confirm(email: string) {
    const user = this.users.get(email.toLowerCase());
    if (!user) throw new Error(`no fake user ${email}`);
    user.emailConfirmed = true;
    await this.sql()`update auth.users set email_confirmed_at = now() where id = ${user.id}`;
  }

  private issue(user: FakeUser): string {
    const token = `fake-access-token-${crypto.randomUUID()}`;
    this.tokens.set(token, user.id);
    return token;
  }

  /** Sign up (what the web app's /api/auth/register does). Returns a token when a session starts. */
  async signUp(email: string, password: string): Promise<{ token: string | null }> {
    const key = email.toLowerCase();
    if (this.users.has(key)) return { token: null }; // obfuscated, like Supabase
    const confirmed = !this.requireEmailConfirmation;
    const { id } = await insertAuthUser(this.sql(), { email: key, confirmed });
    const user: FakeUser = { id, email: key, emailConfirmed: confirmed, password };
    this.users.set(key, user);
    return { token: confirmed ? this.issue(user) : null };
  }

  /** Password sign-in (what the web app's /api/auth/login does). */
  async signIn(email: string, password: string): Promise<string> {
    const user = this.users.get(email.toLowerCase());
    if (!user || user.password !== password) {
      throw new UnauthenticatedError('Email or password is incorrect.');
    }
    if (!user.emailConfirmed) {
      throw new AppError('FORBIDDEN', 'Confirm your email address, then sign in.');
    }
    return this.issue(user);
  }

  /** End a session: its token stops verifying (like a revoked/expired Supabase token). */
  revoke(token: string) {
    this.tokens.delete(token);
  }

  /** A signed-up, confirmed user with a client that sends their bearer token. */
  async client(email: string, password = 'correct horse battery'): Promise<TestBrowser> {
    const { token } = await this.signUp(email, password);
    if (!this.users.get(email.toLowerCase())?.emailConfirmed) await this.confirm(email);
    const browser = new TestBrowser();
    browser.token = token ?? (await this.signIn(email, password));
    return browser;
  }

  gateway = (request: Request): AuthGateway => {
    const token = bearerToken(request);
    const user = () => {
      const userId = token ? this.tokens.get(token) : undefined;
      return [...this.users.values()].find((u) => u.id === userId);
    };
    return {
      getUser: async () => {
        const u = user();
        return u ? { id: u.id, email: u.email, emailConfirmed: u.emailConfirmed } : null;
      },
      getAccessToken: async () => (user() ? token : null),
    };
  };
}
