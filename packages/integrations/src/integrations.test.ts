import { describe, expect, it } from 'vitest';
import { composeApprovalEmail, OPT_OUT_LINE, splitSubject } from './compose';
import { classifyGmailResponse, classifyNetworkError, GmailClient, GmailSendError } from './gmail';
import { createPkcePair, GoogleOAuthClient, GoogleOAuthError, pkceChallenge } from './google-oauth';
import {
  buildMimeMessage,
  encodeHeaderWords,
  InvalidMessageError,
  isEmailAddress,
  toGmailRaw,
} from './mime';
import {
  EXECUTION_COPY,
  EXECUTION_STATUSES,
  executionExplanation,
  GMAIL_SEND_SCOPE,
} from './model';
import { FAKE_CLIENT, FakeGoogle } from './testing';

describe('Google OAuth (send-only, PKCE)', () => {
  it('asks for gmail.send only, offline access, consent and S256', () => {
    const client = new GoogleOAuthClient(FAKE_CLIENT);
    const { challenge } = createPkcePair();
    const url = new URL(client.authorizationUrl('state-123', challenge));
    expect(url.origin + url.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth');
    expect(url.searchParams.get('scope')).toBe(GMAIL_SEND_SCOPE);
    expect(url.searchParams.get('scope')).not.toMatch(/openid|email|profile|readonly/);
    expect(url.searchParams.get('access_type')).toBe('offline');
    expect(url.searchParams.get('prompt')).toBe('consent');
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(url.searchParams.get('code_challenge')).toBe(challenge);
    expect(url.searchParams.get('state')).toBe('state-123');
    expect(url.searchParams.get('redirect_uri')).toBe(FAKE_CLIENT.redirectUri);
    expect(url.searchParams.has('client_secret')).toBe(false);
  });

  it('PKCE verifier and challenge follow RFC 7636', () => {
    const { verifier, challenge } = createPkcePair();
    expect(verifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(challenge).toBe(pkceChallenge(verifier));
    // RFC 7636 appendix B
    expect(pkceChallenge('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk')).toBe(
      'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
    );
  });

  it('exchanges a code only with the right verifier and requires the send scope and a refresh token', async () => {
    const google = new FakeGoogle();
    const client = new GoogleOAuthClient({ ...FAKE_CLIENT, fetch: google.fetch });
    const pkce = createPkcePair();
    const { code } = google.consent(client.authorizationUrl('s', pkce.challenge));
    await expect(client.exchangeCode(code, createPkcePair().verifier)).rejects.toMatchObject({
      reason: 'invalid_grant',
    });
    const again = google.consent(client.authorizationUrl('s', pkce.challenge));
    const grant = await client.exchangeCode(again.code, pkce.verifier);
    expect(grant.refreshToken).toMatch(/^1\/\//);
    expect(grant.scopes).toEqual([GMAIL_SEND_SCOPE]);
    // single use
    await expect(client.exchangeCode(again.code, pkce.verifier)).rejects.toBeInstanceOf(
      GoogleOAuthError,
    );
    google.grantScopes = ['https://www.googleapis.com/auth/userinfo.email'];
    const narrow = google.consent(client.authorizationUrl('s', pkce.challenge));
    await expect(client.exchangeCode(narrow.code, pkce.verifier)).rejects.toMatchObject({
      reason: 'scope_missing',
    });
  });

  it('refreshes, reports invalid_grant, retries provider/network errors, and revokes', async () => {
    const google = new FakeGoogle();
    const client = new GoogleOAuthClient({ ...FAKE_CLIENT, fetch: google.fetch });
    google.refreshTokens.add('1//good-token');
    expect((await client.refreshAccessToken('1//good-token')).accessToken).toMatch(/^ya29\./);
    await expect(client.refreshAccessToken('1//unknown')).rejects.toMatchObject({
      reason: 'invalid_grant',
      retryable: false,
    });
    google.refreshBehaviours.push({ kind: 'status', status: 503 });
    await expect(client.refreshAccessToken('1//good-token')).rejects.toMatchObject({
      retryable: true,
    });
    google.refreshBehaviours.push({ kind: 'throw', error: new TypeError('fetch failed') });
    await expect(client.refreshAccessToken('1//good-token')).rejects.toMatchObject({
      reason: 'network',
      retryable: true,
    });
    expect(await client.revoke('1//good-token')).toBe('revoked');
    expect(google.revoked).toEqual(['1//good-token']);
    expect(await client.revoke('1//good-token')).toBe('revoked'); // already invalid
    const broken = new GoogleOAuthClient({
      ...FAKE_CLIENT,
      fetch: async () => new Response('{}', { status: 500 }),
    });
    expect(await broken.revoke('x')).toBe('failed');
  });
});

describe('Gmail send classification (at most once)', () => {
  it('treats 4xx refusals as not sent and 5xx / 408 as unknown', () => {
    expect(classifyGmailResponse(400, {})).toMatchObject({
      outcome: 'not_sent',
      retryable: false,
      reason: 'gmail_rejected',
    });
    expect(classifyGmailResponse(401, {})).toMatchObject({ outcome: 'not_sent', reconnect: true });
    expect(
      classifyGmailResponse(403, { error: { errors: [{ reason: 'insufficientPermissions' }] } }),
    ).toMatchObject({ outcome: 'not_sent', reconnect: true });
    expect(
      classifyGmailResponse(403, { error: { errors: [{ reason: 'userRateLimitExceeded' }] } }),
    ).toMatchObject({ outcome: 'not_sent', retryable: true, reason: 'gmail_rate_limited' });
    expect(classifyGmailResponse(429, {})).toMatchObject({ outcome: 'not_sent', retryable: true });
    for (const status of [408, 500, 502, 503, 504]) {
      const e = classifyGmailResponse(status, {});
      expect(e.outcome).toBe('unknown');
      expect(e.retryable).toBe(false);
    }
  });

  it('retries only network errors that happen before connecting', () => {
    const refused = new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } });
    expect(classifyNetworkError(refused)).toMatchObject({ outcome: 'not_sent', retryable: true });
    expect(
      classifyNetworkError(new TypeError('fetch failed', { cause: { code: 'ENOTFOUND' } }))
        .retryable,
    ).toBe(true);
    expect(
      classifyNetworkError(new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } })),
    ).toMatchObject({
      outcome: 'unknown',
    });
    const timeout = new DOMException('timed out', 'TimeoutError');
    expect(classifyNetworkError(timeout).outcome).toBe('unknown');
    expect(classifyNetworkError(new Error('?')).outcome).toBe('unknown');
  });

  it('sends the raw message with the bearer token and times out as unknown', async () => {
    const google = new FakeGoogle();
    const client = new GmailClient({ fetch: google.fetch, timeoutMs: 50 });
    const raw = toGmailRaw(
      buildMimeMessage({
        to: 'hr@acme.com',
        subject: 'Hi',
        text: 'Hello',
        messageId: '<a.b@zuilt.app>',
      }),
    );
    expect(await client.send('ya29.token', raw, null)).toEqual({
      id: 'msg-1',
      threadId: 'thread-1',
    });
    expect(google.sent[0]!.headers.to).toBe('hr@acme.com');
    google.sendBehaviours.push({ kind: 'hang' });
    const err = await client.send('ya29.token', raw).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GmailSendError);
    expect((err as GmailSendError).outcome).toBe('unknown');
  });
});

describe('MIME builder', () => {
  it('builds a UTF-8 plain-text message with threading headers', () => {
    const message = buildMimeMessage({
      to: 'recruiter@acme.com',
      subject: 'Frontend Engineer at Acme — Ọbí',
      text: 'Hello Ada,\n\nThanks — ẹ ṣé.\n',
      messageId: '<zuilt.1@zuilt.app>',
      inReplyTo: '<zuilt.0@zuilt.app>',
      date: new Date('2026-12-28T10:00:00Z'),
    });
    expect(message).toContain('To: recruiter@acme.com\r\n');
    expect(message).toContain('Subject: =?UTF-8?B?');
    expect(message).toContain('In-Reply-To: <zuilt.0@zuilt.app>');
    expect(message).toContain('References: <zuilt.0@zuilt.app>');
    expect(message).toContain('Content-Type: text/plain; charset="UTF-8"');
    const body = message.split('\r\n\r\n')[1]!;
    expect(body.split('\r\n').every((l) => l.length <= 76)).toBe(true);
    expect(Buffer.from(body.replace(/\r\n/g, ''), 'base64').toString('utf8')).toContain('ẹ ṣé');
  });

  it('refuses header injection and bad recipients', () => {
    const base = { to: 'a@acme.com', subject: 'x', text: 'y', messageId: '<m@zuilt.app>' };
    expect(() => buildMimeMessage({ ...base, to: 'a@acme.com\r\nBcc: x@evil.com' })).toThrow(
      InvalidMessageError,
    );
    expect(() => buildMimeMessage({ ...base, to: 'Ada <a@acme.com>' })).toThrow(
      InvalidMessageError,
    );
    expect(() => buildMimeMessage({ ...base, messageId: 'nope' })).toThrow(InvalidMessageError);
    expect(() => buildMimeMessage({ ...base, text: '   ' })).toThrow(InvalidMessageError);
    // line breaks inside a subject are folded into spaces, never into a new header
    const msg = buildMimeMessage({ ...base, subject: 'Hello\r\nBcc: x@evil.com' });
    expect(msg).not.toMatch(/^Bcc:/m);
    expect(isEmailAddress('a@b.co')).toBe(true);
    expect(isEmailAddress('a b@c.co')).toBe(false);
  });

  it('splits long non-ASCII subjects into short encoded words', () => {
    const encoded = encodeHeaderWords('Ọ'.repeat(60));
    const words = encoded.split('\r\n ');
    expect(words.length).toBeGreaterThan(1);
    expect(words.every((w) => w.length <= 75)).toBe(true);
  });
});

describe('composing the approved email', () => {
  const doc = (kind: string, body: string, content: Record<string, unknown> | null = null) => ({
    id: kind,
    kind,
    body,
    content,
  });

  it('sends exactly the approved message text and uses its subject line', () => {
    const body =
      'Subject: Frontend Engineer at Acme\n\nDear Ada,\n\nI built the dashboard.\n\nKind regards,\nAda Obi';
    const email = composeApprovalEmail({
      actionType: 'send_email',
      opportunityTitle: 'Frontend Engineer',
      company: 'Acme',
      documents: [
        doc('outreach_message', body, {
          format: 'structured',
          subject: 'Frontend Engineer at Acme',
        }),
      ],
    });
    expect(email.subject).toBe('Frontend Engineer at Acme');
    expect(email.text).toBe(`${body.replace(/^Subject: .*\n\n/, '')}\n\n--\n${OPT_OUT_LINE}`);
    expect(splitSubject('No subject here').subject).toBeNull();
  });

  it('falls back to a deterministic subject and joins an emailed application', () => {
    const follow = composeApprovalEmail({
      actionType: 'send_followup',
      opportunityTitle: 'Frontend Engineer',
      company: null,
      documents: [doc('follow_up_message', 'Hello again', { format: 'text' })],
    });
    expect(follow.subject).toBe('Following up on my application: Frontend Engineer');
    const app = composeApprovalEmail({
      actionType: 'submit_application',
      opportunityTitle: 'Frontend Engineer',
      company: 'Acme',
      documents: [
        doc('cover_letter', 'Dear team,\n\nLetter.'),
        doc('answers', 'Q: Why?\nA: Because.'),
      ],
    });
    expect(app.subject).toBe('Application: Frontend Engineer at Acme');
    expect(app.text).toBe('Dear team,\n\nLetter.\n\nApplication answers\n\nQ: Why?\nA: Because.');
    expect(() =>
      composeApprovalEmail({
        actionType: 'send_message',
        opportunityTitle: null,
        company: null,
        documents: [],
      }),
    ).toThrow(InvalidMessageError);
  });
});

describe('execution copy', () => {
  it('has a label for every status and explains unknown outcomes', () => {
    for (const s of EXECUTION_STATUSES) expect(EXECUTION_COPY[s].label.length).toBeGreaterThan(0);
    expect(executionExplanation('outcome_unknown', null)).toMatch(/Sent folder/);
    expect(executionExplanation('waiting_for_connection', 'gmail_not_connected')).toMatch(
      /Connect Gmail/,
    );
    expect(executionExplanation('queued', null)).toBeNull();
  });
});
