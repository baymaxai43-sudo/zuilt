import { createHash, randomBytes } from 'node:crypto';
import { GMAIL_SEND_SCOPE } from './model';

/**
 * Google OAuth 2.0 for the send-only Gmail connection (authorization code flow with PKCE,
 * S256). Only the gmail.send scope is requested: no sign-in, no profile, no inbox access.
 * `access_type=offline` + `prompt=consent` so Google returns a refresh token every time.
 * HTTP goes through an injected fetch so tests never reach Google.
 */

export const GOOGLE_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
export const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
export const GOOGLE_REVOKE_URL = 'https://oauth2.googleapis.com/revoke';

export type GoogleOAuthErrorReason =
  | 'invalid_grant'
  | 'access_denied'
  | 'scope_missing'
  | 'no_refresh_token'
  | 'network'
  | 'provider_error'
  | 'invalid_response';

export class GoogleOAuthError extends Error {
  readonly reason: GoogleOAuthErrorReason;
  readonly retryable: boolean;
  constructor(reason: GoogleOAuthErrorReason, retryable = false) {
    super(`Google OAuth failed: ${reason}`);
    this.name = 'GoogleOAuthError';
    this.reason = reason;
    this.retryable = retryable;
  }
}

const b64url = (buf: Buffer) => buf.toString('base64url');

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

/** A random OAuth state (sent to Google; only its sha256 is stored). */
export function createOAuthState(): string {
  return b64url(randomBytes(32));
}

/** RFC 7636 PKCE pair: a 43-character verifier and its S256 challenge. */
export function createPkcePair(): { verifier: string; challenge: string } {
  const verifier = b64url(randomBytes(32));
  return { verifier, challenge: pkceChallenge(verifier) };
}

export function pkceChallenge(verifier: string): string {
  return b64url(createHash('sha256').update(verifier, 'ascii').digest());
}

export interface GoogleOAuthOptions {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

export interface TokenGrant {
  refreshToken: string;
  scopes: string[];
}

export interface AccessToken {
  accessToken: string;
  expiresIn: number;
  scopes: string[];
}

export class GoogleOAuthClient {
  readonly #opts: Required<Omit<GoogleOAuthOptions, 'fetch'>> & { fetch: typeof fetch };

  constructor(opts: GoogleOAuthOptions) {
    this.#opts = {
      timeoutMs: 15_000,
      ...opts,
      fetch: opts.fetch ?? ((input, init) => fetch(input, init)),
    };
  }

  authorizationUrl(state: string, codeChallenge: string): string {
    const url = new URL(GOOGLE_AUTH_URL);
    url.search = new URLSearchParams({
      client_id: this.#opts.clientId,
      redirect_uri: this.#opts.redirectUri,
      response_type: 'code',
      scope: GMAIL_SEND_SCOPE,
      access_type: 'offline',
      prompt: 'consent',
      include_granted_scopes: 'false',
      state,
      code_challenge: codeChallenge,
      code_challenge_method: 'S256',
    }).toString();
    return url.toString();
  }

  async #post(
    url: string,
    form: Record<string, string>,
  ): Promise<{ status: number; body: Record<string, unknown> }> {
    let res: Response;
    try {
      res = await this.#opts.fetch(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          accept: 'application/json',
        },
        body: new URLSearchParams(form).toString(),
        signal: AbortSignal.timeout(this.#opts.timeoutMs),
        redirect: 'error',
      });
    } catch {
      throw new GoogleOAuthError('network', true);
    }
    let body: Record<string, unknown> = {};
    try {
      const parsed: unknown = await res.json();
      if (parsed && typeof parsed === 'object') body = parsed as Record<string, unknown>;
    } catch {
      body = {};
    }
    return { status: res.status, body };
  }

  #failure(status: number, body: Record<string, unknown>): GoogleOAuthError {
    const error = typeof body.error === 'string' ? body.error : '';
    if (error === 'invalid_grant') return new GoogleOAuthError('invalid_grant');
    if (error === 'access_denied' || error === 'unauthorized_client')
      return new GoogleOAuthError('access_denied');
    return new GoogleOAuthError('provider_error', status >= 500 || status === 429);
  }

  static scopesOf(body: Record<string, unknown>): string[] {
    return typeof body.scope === 'string' ? body.scope.split(/\s+/).filter(Boolean) : [];
  }

  /** Exchange the callback's code (with the PKCE verifier) for a refresh token. */
  async exchangeCode(code: string, verifier: string): Promise<TokenGrant> {
    const { status, body } = await this.#post(GOOGLE_TOKEN_URL, {
      code,
      client_id: this.#opts.clientId,
      client_secret: this.#opts.clientSecret,
      redirect_uri: this.#opts.redirectUri,
      grant_type: 'authorization_code',
      code_verifier: verifier,
    });
    if (status !== 200) throw this.#failure(status, body);
    const scopes = GoogleOAuthClient.scopesOf(body);
    if (!scopes.includes(GMAIL_SEND_SCOPE)) throw new GoogleOAuthError('scope_missing');
    if (typeof body.refresh_token !== 'string' || body.refresh_token.length < 10) {
      throw new GoogleOAuthError('no_refresh_token');
    }
    return { refreshToken: body.refresh_token, scopes };
  }

  /** A short-lived access token for one send. invalid_grant = the member must reconnect. */
  async refreshAccessToken(refreshToken: string): Promise<AccessToken> {
    const { status, body } = await this.#post(GOOGLE_TOKEN_URL, {
      refresh_token: refreshToken,
      client_id: this.#opts.clientId,
      client_secret: this.#opts.clientSecret,
      grant_type: 'refresh_token',
    });
    if (status !== 200) throw this.#failure(status, body);
    if (typeof body.access_token !== 'string' || body.access_token.length < 10) {
      throw new GoogleOAuthError('invalid_response', true);
    }
    const scopes = GoogleOAuthClient.scopesOf(body);
    if (scopes.length > 0 && !scopes.includes(GMAIL_SEND_SCOPE)) {
      throw new GoogleOAuthError('scope_missing');
    }
    return {
      accessToken: body.access_token,
      expiresIn: typeof body.expires_in === 'number' ? body.expires_in : 3600,
      scopes,
    };
  }

  /** Revoke the grant at Google. An already invalid token counts as revoked. */
  async revoke(token: string): Promise<'revoked' | 'failed'> {
    try {
      const { status, body } = await this.#post(GOOGLE_REVOKE_URL, { token });
      if (status === 200) return 'revoked';
      if (status === 400 && (body.error === 'invalid_token' || body.error === 'invalid_grant'))
        return 'revoked';
      return 'failed';
    } catch {
      return 'failed';
    }
  }
}
