import { describe, expect, it } from 'vitest';
import { createLogger, redact, redactString, REDACTED, type LogLevel } from './index';

function capture(level: LogLevel = 'trace') {
  const lines: Record<string, unknown>[] = [];
  const logger = createLogger({
    level,
    bindings: { service: 'test' },
    sink: (line) => lines.push(JSON.parse(line) as Record<string, unknown>),
    now: () => new Date('2026-01-01T00:00:00.000Z'),
  });
  return { logger, lines };
}

// Fake, clearly non-real secret shapes used only to exercise the patterns.
const FAKE_JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJyb2xlIjoic2VydmljZV9yb2xlIn0.c2lnbmF0dXJlLWZha2U'; // secret-scan:allow (fake fixture)
const FAKE_GOOGLE_KEY = `AIza${'X'.repeat(35)}`;

describe('logger', () => {
  it('writes structured JSON with bindings, level and time', () => {
    const { logger, lines } = capture();
    logger.info('hello', { route: '/api/health' });
    expect(lines).toEqual([
      {
        time: '2026-01-01T00:00:00.000Z',
        level: 'info',
        msg: 'hello',
        service: 'test',
        route: '/api/health',
      },
    ]);
  });

  it('respects the level threshold', () => {
    const { logger, lines } = capture('warn');
    logger.debug('nope');
    logger.info('nope');
    logger.warn('yes');
    expect(lines.map((l) => l.msg)).toEqual(['yes']);
    expect(logger.isLevelEnabled('error')).toBe(true);
    expect(logger.isLevelEnabled('info')).toBe(false);
  });

  it('silent writes nothing', () => {
    const { logger, lines } = capture('silent');
    logger.fatal('nothing');
    expect(lines).toHaveLength(0);
  });

  it('child loggers merge bindings', () => {
    const { logger, lines } = capture();
    logger.child({ requestId: 'req_1' }).info('child');
    expect(lines[0]).toMatchObject({ service: 'test', requestId: 'req_1', msg: 'child' });
  });
});

describe('redaction', () => {
  it('redacts sensitive keys at any depth', () => {
    const { logger, lines } = capture();
    logger.info('config', {
      password: 'hunter2',
      nested: {
        apiKey: 'abc',
        GEMINI_API_KEY: 'abc',
        SUPABASE_SERVICE_ROLE_KEY: 'x',
        DATABASE_URL: 'x',
      },
      headers: { authorization: 'Bearer abcdefghijklmnop', cookie: 'sb=1' },
      list: [{ refresh_token: 'r' }],
      safe: 'visible',
    });
    const out = JSON.stringify(lines[0]);
    expect(out).not.toContain('hunter2');
    expect(out).not.toContain('abcdefghijklmnop');
    expect(lines[0]).toMatchObject({
      password: REDACTED,
      nested: {
        apiKey: REDACTED,
        GEMINI_API_KEY: REDACTED,
        SUPABASE_SERVICE_ROLE_KEY: REDACTED,
        DATABASE_URL: REDACTED,
      },
      headers: { authorization: REDACTED, cookie: REDACTED },
      list: [{ refresh_token: REDACTED }],
      safe: 'visible',
    });
  });

  it('redacts secret-shaped values under innocuous keys and in messages', () => {
    const { logger, lines } = capture();
    logger.error(`connect failed postgres://app:s3cretPw@db.local:5432/zuilt with ${FAKE_JWT}`, {
      detail: `key ${FAKE_GOOGLE_KEY} rejected`,
      header: 'Bearer abcdefghijklmnopqrstuvwxyz',
      text: 'client_secret=topsecretvalue&x=1',
    });
    const out = JSON.stringify(lines[0]);
    expect(out).not.toContain('s3cretPw');
    expect(out).not.toContain(FAKE_JWT);
    expect(out).not.toContain(FAKE_GOOGLE_KEY);
    expect(out).not.toContain('abcdefghijklmnopqrstuvwxyz');
    expect(out).not.toContain('topsecretvalue');
    expect(lines[0]?.msg).toContain(`postgres://app:${REDACTED}@db.local:5432/zuilt`);
  });

  it('serialises errors with redacted message, stack and cause', () => {
    const cause = new Error('password=letmein');
    const err = new Error(`boom ${FAKE_JWT}`, { cause });
    const result = redact({ err }) as {
      err: { message: string; stack: string; cause: { message: string } };
    };
    expect(result.err.message).toBe(`boom ${REDACTED}`);
    expect(result.err.stack).not.toContain(FAKE_JWT);
    expect(result.err.cause.message).toBe(`password=${REDACTED}`);
  });

  it('handles circular structures and does not mutate input', () => {
    const input: Record<string, unknown> = { token: 't', name: 'n' };
    input.self = input;
    const result = redact(input) as Record<string, unknown>;
    expect(result).toEqual({ token: REDACTED, name: 'n', self: '[Circular]' });
    expect(input.token).toBe('t');
  });

  it('leaves ordinary strings unchanged', () => {
    expect(redactString('Workspace created for campaign Frontend Developer — Remote')).toBe(
      'Workspace created for campaign Frontend Developer — Remote',
    );
  });
});
