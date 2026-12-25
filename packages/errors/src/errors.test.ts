import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  AppError,
  ConfigError,
  ERROR_CODES,
  ForbiddenError,
  httpStatusFor,
  NotFoundError,
  NotImplementedError,
  toAppError,
  toErrorEnvelope,
  toSuccessEnvelope,
  ValidationError,
} from './index';

describe('AppError', () => {
  it('maps codes to HTTP statuses', () => {
    expect(new NotFoundError().httpStatus).toBe(404);
    expect(new ForbiddenError().httpStatus).toBe(403);
    expect(new ValidationError().httpStatus).toBe(400);
    expect(new NotImplementedError().httpStatus).toBe(501);
    expect(new AppError('RATE_LIMITED').httpStatus).toBe(429);
    for (const [code, status] of Object.entries(ERROR_CODES)) {
      expect(new AppError(code as keyof typeof ERROR_CODES).httpStatus).toBe(status);
    }
  });

  it('exposes 4xx messages but hides 5xx messages by default', () => {
    expect(new NotFoundError('Campaign not found').publicMessage).toBe('Campaign not found');
    expect(new AppError('INTERNAL_ERROR', 'db password wrong').publicMessage).toBe(
      'An unexpected error occurred.',
    );
    expect(new ConfigError('GEMINI_API_KEY missing').publicMessage).toBe(
      'The service is not configured correctly.',
    );
    expect(new NotImplementedError('Campaigns arrive in M5').publicMessage).toBe(
      'Campaigns arrive in M5',
    );
  });
});

describe('toErrorEnvelope', () => {
  it('produces the documented failure envelope for app errors', () => {
    const envelope = toErrorEnvelope(
      new NotFoundError('Workspace not found', { details: { id: 'w1' } }),
      'req_123',
    );
    expect(envelope).toEqual({
      ok: false,
      error: {
        code: 'NOT_FOUND',
        message: 'Workspace not found',
        requestId: 'req_123',
        details: { id: 'w1' },
      },
    });
  });

  it('never leaks unknown error messages, causes or stacks', () => {
    const envelope = toErrorEnvelope(
      new Error('connect ECONNREFUSED postgres://u:pw@10.0.0.1'),
      'req_x',
    );
    expect(envelope).toEqual({
      ok: false,
      error: {
        code: 'INTERNAL_ERROR',
        message: 'An unexpected error occurred.',
        requestId: 'req_x',
      },
    });
    expect(JSON.stringify(envelope)).not.toContain('pw@');
  });

  it('handles non-Error throwables', () => {
    expect(toErrorEnvelope('string thrown', 'r').error.code).toBe('INTERNAL_ERROR');
    expect(toErrorEnvelope(undefined, 'r').error.code).toBe('INTERNAL_ERROR');
  });

  it('drops details from non-exposed errors', () => {
    const envelope = toErrorEnvelope(new ConfigError('bad', { details: { variable: 'X' } }), 'r');
    expect(envelope.error.details).toBeUndefined();
  });

  it('converts zod errors to VALIDATION_ERROR without echoing input values', () => {
    const schema = z.object({ email: z.email(), age: z.number().int() });
    const result = schema.safeParse({ email: 'secret-input-value', age: 1.5 });
    expect(result.success).toBe(false);
    const envelope = toErrorEnvelope(result.error, 'r');
    expect(envelope.error.code).toBe('VALIDATION_ERROR');
    expect(httpStatusFor(result.error)).toBe(400);
    const paths = (envelope.error.details as { path: string }[]).map((d) => d.path).sort();
    expect(paths).toEqual(['age', 'email']);
    expect(JSON.stringify(envelope)).not.toContain('secret-input-value');
  });

  it('keeps AppError identity through toAppError', () => {
    const err = new ForbiddenError();
    expect(toAppError(err)).toBe(err);
  });
});

describe('toSuccessEnvelope', () => {
  it('wraps data with the request id', () => {
    expect(toSuccessEnvelope({ a: 1 }, 'req_1')).toEqual({
      ok: true,
      data: { a: 1 },
      requestId: 'req_1',
    });
  });
});
