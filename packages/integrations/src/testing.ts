/**
 * TEST-ONLY stand-in for Google (OAuth token + revoke endpoints and Gmail's
 * users.messages.send) behind an injected fetch. Never import from application code.
 * It enforces what Google enforces that matters here: the client credentials, the redirect
 * URI, PKCE (S256) and single-use codes, and only the gmail.send scope.
 */
import { createHash, randomBytes } from 'node:crypto';
import { GMAIL_SEND_URL } from './gmail';
import { GOOGLE_REVOKE_URL, GOOGLE_TOKEN_URL } from './google-oauth';
import { GMAIL_SEND_SCOPE } from './model';
import { TokenCipher } from './crypto';
import { GmailClient } from './gmail';
import { GoogleOAuthClient } from './google-oauth';
import type { GmailRuntime } from './runtime';

export interface SentEmail {
  accessToken: string;
  threadId: string | null;
  raw: string;
  /** The decoded RFC 5322 message. */
  message: string;
  /** The decoded text body. */
  text: string;
  headers: Record<string, string>;
}

/** What the next send (or token refresh) does instead of succeeding. */
export type FakeBehaviour =
  | { kind: 'status'; status: number; body?: unknown }
  | { kind: 'throw'; error: unknown }
  | { kind: 'hang' };

export const FAKE_CLIENT = {
  clientId: 'test-client-id.apps.googleusercontent.com',
  clientSecret: 'test-client-secret',
  redirectUri: 'https://api.zuilt.test/api/integrations/gmail/callback',
};

function decodeMessage(raw: string) {
  const message = Buffer.from(raw, 'base64url').toString('utf8');
  const [head, ...rest] = message.split('\r\n\r\n');
  const headers: Record<string, string> = {};
  for (const line of head!.replace(/\r\n /g, ' ').split('\r\n')) {
    const i = line.indexOf(':');
    headers[line.slice(0, i).toLowerCase()] = line.slice(i + 1).trim();
  }
  const text = Buffer.from(rest.join('\r\n\r\n').replace(/\r\n/g, ''), 'base64')
    .toString('utf8')
    .replace(/\r\n/g, '\n')
    .trim();
  return { message, headers, text };
}

export class FakeGoogle {
  readonly sent: SentEmail[] = [];
  readonly revoked: string[] = [];
  readonly refreshTokens = new Set<string>();
  readonly #codes = new Map<string, { challenge: string; scopes: string[] }>();
  readonly sendBehaviours: FakeBehaviour[] = [];
  readonly refreshBehaviours: FakeBehaviour[] = [];
  /** Scopes granted on the next consent. */
  grantScopes = [GMAIL_SEND_SCOPE];
  sendCalls = 0;
  #seq = 0;

  /** Simulate the member consenting at Google: returns the code Google would redirect with. */
  consent(authorizationUrl: string): { code: string; state: string } {
    const url = new URL(authorizationUrl);
    if (url.searchParams.get('code_challenge_method') !== 'S256')
      throw new Error('PKCE S256 required');
    if (url.searchParams.get('scope') !== GMAIL_SEND_SCOPE)
      throw new Error('only gmail.send may be requested');
    if (url.searchParams.get('redirect_uri') !== FAKE_CLIENT.redirectUri)
      throw new Error('redirect_uri');
    const code = `code-${randomBytes(8).toString('hex')}`;
    this.#codes.set(code, {
      challenge: url.searchParams.get('code_challenge')!,
      scopes: [...this.grantScopes],
    });
    return { code, state: url.searchParams.get('state')! };
  }

  readonly fetch: typeof fetch = async (input, init) => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const json = (status: number, body: unknown) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' },
      });
    if (url === GOOGLE_TOKEN_URL) {
      const form = new URLSearchParams(String(init?.body ?? ''));
      if (
        form.get('client_id') !== FAKE_CLIENT.clientId ||
        form.get('client_secret') !== FAKE_CLIENT.clientSecret
      ) {
        return json(401, { error: 'invalid_client' });
      }
      if (form.get('grant_type') === 'authorization_code') {
        const entry = this.#codes.get(form.get('code') ?? '');
        this.#codes.delete(form.get('code') ?? '');
        const challenge = createHash('sha256')
          .update(form.get('code_verifier') ?? '')
          .digest('base64url');
        if (
          !entry ||
          entry.challenge !== challenge ||
          form.get('redirect_uri') !== FAKE_CLIENT.redirectUri
        ) {
          return json(400, { error: 'invalid_grant' });
        }
        const refresh = `1//refresh-${++this.#seq}-${randomBytes(6).toString('hex')}`;
        this.refreshTokens.add(refresh);
        return json(200, {
          access_token: `ya29.access-${this.#seq}`,
          refresh_token: refresh,
          expires_in: 3599,
          scope: entry.scopes.join(' '),
          token_type: 'Bearer',
        });
      }
      if (form.get('grant_type') === 'refresh_token') {
        const next = this.refreshBehaviours.shift();
        if (next) return this.#behave(next);
        if (!this.refreshTokens.has(form.get('refresh_token') ?? '')) {
          return json(400, { error: 'invalid_grant' });
        }
        return json(200, {
          access_token: `ya29.access-${++this.#seq}`,
          expires_in: 3599,
          scope: GMAIL_SEND_SCOPE,
          token_type: 'Bearer',
        });
      }
      return json(400, { error: 'unsupported_grant_type' });
    }
    if (url === GOOGLE_REVOKE_URL) {
      const token = new URLSearchParams(String(init?.body ?? '')).get('token') ?? '';
      if (!this.refreshTokens.delete(token)) return json(400, { error: 'invalid_token' });
      this.revoked.push(token);
      return json(200, {});
    }
    if (url === GMAIL_SEND_URL) {
      this.sendCalls += 1;
      const next = this.sendBehaviours.shift();
      if (next) return this.#behave(next, init?.signal ?? undefined);
      const auth = new Headers(init?.headers).get('authorization') ?? '';
      if (!auth.startsWith('Bearer ya29.'))
        return json(401, { error: { status: 'UNAUTHENTICATED' } });
      const body = JSON.parse(String(init?.body)) as { raw: string; threadId?: string };
      const decoded = decodeMessage(body.raw);
      this.sent.push({
        accessToken: auth.slice(7),
        threadId: body.threadId ?? null,
        raw: body.raw,
        ...decoded,
      });
      return json(200, {
        id: `msg-${this.sent.length}`,
        threadId: body.threadId ?? `thread-${this.sent.length}`,
        labelIds: ['SENT'],
      });
    }
    return json(404, { error: 'not_found' });
  };

  #behave(b: FakeBehaviour, signal?: AbortSignal): Promise<Response> {
    if (b.kind === 'throw') return Promise.reject(b.error);
    if (b.kind === 'hang') {
      return new Promise((_, reject) => {
        signal?.addEventListener('abort', () => reject(signal.reason));
      });
    }
    return Promise.resolve(
      new Response(JSON.stringify(b.body ?? {}), {
        status: b.status,
        headers: { 'content-type': 'application/json' },
      }),
    );
  }

  /** A Gmail runtime wired to this fake. */
  runtime(key: Buffer = Buffer.alloc(32, 9), timeoutMs = 2_000): GmailRuntime {
    return {
      oauth: new GoogleOAuthClient({ ...FAKE_CLIENT, fetch: this.fetch, timeoutMs }),
      client: new GmailClient({ fetch: this.fetch, timeoutMs }),
      cipher: new TokenCipher(key),
    };
  }
}
