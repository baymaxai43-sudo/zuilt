/**
 * Gmail send adapter (users.messages.send, scope gmail.send). Every failure is classified by
 * whether Gmail can have sent the email:
 *
 *   not_sent  — the request never reached Gmail, or Gmail refused it before accepting it
 *               (4xx). Safe to retry when `retryable`; `reconnect` when the grant stopped
 *               working (401/403 permission).
 *   unknown   — the request may have reached Gmail and we do not know what happened (timeout,
 *               connection dropped mid-request, 5xx). NEVER retried: ZUILT sends at most once.
 */

export const GMAIL_SEND_URL = 'https://gmail.googleapis.com/gmail/v1/users/me/messages/send';

export type GmailOutcome = 'not_sent' | 'unknown';

export class GmailSendError extends Error {
  readonly outcome: GmailOutcome;
  readonly retryable: boolean;
  readonly reconnect: boolean;
  readonly reason: string;
  constructor(init: {
    outcome: GmailOutcome;
    reason: string;
    retryable?: boolean;
    reconnect?: boolean;
  }) {
    super(`Gmail send failed: ${init.reason}`);
    this.name = 'GmailSendError';
    this.outcome = init.outcome;
    this.reason = init.reason;
    this.retryable = init.outcome === 'not_sent' && (init.retryable ?? false);
    this.reconnect = init.outcome === 'not_sent' && (init.reconnect ?? false);
  }
}

/** Errors raised before any byte of the request can have reached Gmail. */
const PRE_CONNECT_CODES = new Set([
  'ENOTFOUND',
  'EAI_AGAIN',
  'ECONNREFUSED',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'UND_ERR_CONNECT_TIMEOUT',
  'CERT_HAS_EXPIRED',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'ERR_TLS_CERT_ALTNAME_INVALID',
]);

function errorCode(error: unknown): string | null {
  let current: unknown = error;
  for (let i = 0; i < 4 && current && typeof current === 'object'; i++) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === 'string') return code;
    current = (current as { cause?: unknown }).cause;
  }
  return null;
}

export function classifyNetworkError(error: unknown): GmailSendError {
  const code = errorCode(error);
  if (code && PRE_CONNECT_CODES.has(code)) {
    return new GmailSendError({
      outcome: 'not_sent',
      reason: 'gmail_unreachable',
      retryable: true,
    });
  }
  return new GmailSendError({ outcome: 'unknown', reason: 'network_unknown' });
}

export function classifyGmailResponse(status: number, body: unknown): GmailSendError {
  const reasons = new Set<string>();
  const err = (body as { error?: { errors?: { reason?: unknown }[]; status?: unknown } } | null)
    ?.error;
  for (const e of err?.errors ?? []) if (typeof e.reason === 'string') reasons.add(e.reason);
  if (typeof err?.status === 'string') reasons.add(err.status);
  if (
    status === 429 ||
    [...reasons].some((r) => /rateLimit|RESOURCE_EXHAUSTED|dailyLimit|quota/i.test(r))
  ) {
    return new GmailSendError({
      outcome: 'not_sent',
      reason: 'gmail_rate_limited',
      retryable: true,
    });
  }
  if (status === 401) {
    return new GmailSendError({
      outcome: 'not_sent',
      reason: 'gmail_reconnect_required',
      reconnect: true,
    });
  }
  if (status === 403) {
    return new GmailSendError({
      outcome: 'not_sent',
      reason: 'gmail_reconnect_required',
      reconnect: true,
    });
  }
  if (status >= 400 && status < 500 && status !== 408) {
    return new GmailSendError({ outcome: 'not_sent', reason: 'gmail_rejected' });
  }
  // 408 and 5xx: Gmail may have accepted the message.
  return new GmailSendError({ outcome: 'unknown', reason: 'gmail_server_error' });
}

export interface GmailSendResult {
  id: string | null;
  threadId: string | null;
}

export interface GmailClientOptions {
  fetch?: typeof fetch;
  timeoutMs?: number;
  sendUrl?: string;
}

export class GmailClient {
  readonly #fetch: typeof fetch;
  readonly #timeoutMs: number;
  readonly #url: string;

  constructor(opts: GmailClientOptions = {}) {
    this.#fetch = opts.fetch ?? ((input, init) => fetch(input, init));
    this.#timeoutMs = opts.timeoutMs ?? 30_000;
    this.#url = opts.sendUrl ?? GMAIL_SEND_URL;
  }

  /** Send a raw RFC 5322 message (base64url). Throws GmailSendError. */
  async send(accessToken: string, raw: string, threadId?: string | null): Promise<GmailSendResult> {
    let res: Response;
    try {
      res = await this.#fetch(this.#url, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${accessToken}`,
          'content-type': 'application/json',
          accept: 'application/json',
        },
        body: JSON.stringify(threadId ? { raw, threadId } : { raw }),
        signal: AbortSignal.timeout(this.#timeoutMs),
        redirect: 'error',
      });
    } catch (error) {
      throw classifyNetworkError(error);
    }
    let body: unknown = null;
    try {
      body = await res.json();
    } catch {
      body = null;
    }
    if (res.status >= 200 && res.status < 300) {
      const b = (body ?? {}) as { id?: unknown; threadId?: unknown };
      return {
        id: typeof b.id === 'string' ? b.id : null,
        threadId: typeof b.threadId === 'string' ? b.threadId : null,
      };
    }
    throw classifyGmailResponse(res.status, body);
  }
}
