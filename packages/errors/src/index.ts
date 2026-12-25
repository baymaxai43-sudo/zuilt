/**
 * @zuilt/errors — typed application errors and the API error envelope.
 *
 * Every API response in ZUILT uses one of two shapes:
 *   success: { ok: true,  data, requestId }
 *   failure: { ok: false, error: { code, message, requestId, details? } }
 *
 * Unknown errors are never echoed to clients: they become INTERNAL_ERROR with a
 * generic message, and the original is only logged (with redaction) server-side.
 */

export const ERROR_CODES = {
  VALIDATION_ERROR: 400,
  BAD_REQUEST: 400,
  UNAUTHENTICATED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  METHOD_NOT_ALLOWED: 405,
  CONFLICT: 409,
  RATE_LIMITED: 429,
  INTERNAL_ERROR: 500,
  CONFIG_ERROR: 500,
  NOT_IMPLEMENTED: 501,
  UPSTREAM_ERROR: 502,
  SERVICE_UNAVAILABLE: 503,
} as const;

export type ErrorCode = keyof typeof ERROR_CODES;

export type ErrorDetails = Record<string, unknown> | ReadonlyArray<unknown>;

export interface AppErrorOptions {
  /** Safe, client-visible structured details. Never put secrets or raw input here. */
  details?: ErrorDetails;
  /** Underlying error, kept for server-side logging only. */
  cause?: unknown;
  /** Whether `message` is safe to show to clients. Defaults to true for 4xx, false for 5xx. */
  expose?: boolean;
}

const GENERIC_MESSAGES: Record<ErrorCode, string> = {
  VALIDATION_ERROR: 'The request is invalid.',
  BAD_REQUEST: 'The request could not be processed.',
  UNAUTHENTICATED: 'Authentication is required.',
  FORBIDDEN: 'You do not have permission to perform this action.',
  NOT_FOUND: 'The requested resource was not found.',
  METHOD_NOT_ALLOWED: 'This method is not allowed on this resource.',
  CONFLICT: 'The request conflicts with the current state.',
  RATE_LIMITED: 'Too many requests. Please slow down.',
  INTERNAL_ERROR: 'An unexpected error occurred.',
  CONFIG_ERROR: 'The service is not configured correctly.',
  NOT_IMPLEMENTED: 'This feature is not available yet.',
  UPSTREAM_ERROR: 'An upstream service failed.',
  SERVICE_UNAVAILABLE: 'The service is temporarily unavailable.',
};

export class AppError extends Error {
  readonly code: ErrorCode;
  readonly httpStatus: number;
  readonly details: ErrorDetails | undefined;
  readonly expose: boolean;

  constructor(code: ErrorCode, message?: string, options: AppErrorOptions = {}) {
    super(
      message ?? GENERIC_MESSAGES[code],
      options.cause === undefined ? undefined : { cause: options.cause },
    );
    this.name = 'AppError';
    this.code = code;
    this.httpStatus = ERROR_CODES[code];
    this.details = options.details;
    this.expose = options.expose ?? this.httpStatus < 500;
  }

  /** The message that may be shown to a client. */
  get publicMessage(): string {
    return this.expose ? this.message : GENERIC_MESSAGES[this.code];
  }
}

export class ValidationError extends AppError {
  constructor(message = GENERIC_MESSAGES.VALIDATION_ERROR, options: AppErrorOptions = {}) {
    super('VALIDATION_ERROR', message, options);
    this.name = 'ValidationError';
  }
}

export class NotFoundError extends AppError {
  constructor(message = GENERIC_MESSAGES.NOT_FOUND, options: AppErrorOptions = {}) {
    super('NOT_FOUND', message, options);
    this.name = 'NotFoundError';
  }
}

export class UnauthenticatedError extends AppError {
  constructor(message = GENERIC_MESSAGES.UNAUTHENTICATED, options: AppErrorOptions = {}) {
    super('UNAUTHENTICATED', message, options);
    this.name = 'UnauthenticatedError';
  }
}

export class ForbiddenError extends AppError {
  constructor(message = GENERIC_MESSAGES.FORBIDDEN, options: AppErrorOptions = {}) {
    super('FORBIDDEN', message, options);
    this.name = 'ForbiddenError';
  }
}

export class ConfigError extends AppError {
  constructor(message = GENERIC_MESSAGES.CONFIG_ERROR, options: AppErrorOptions = {}) {
    super('CONFIG_ERROR', message, { expose: false, ...options });
    this.name = 'ConfigError';
  }
}

export class NotImplementedError extends AppError {
  constructor(message = GENERIC_MESSAGES.NOT_IMPLEMENTED, options: AppErrorOptions = {}) {
    // A not-implemented message describes our own roadmap, so it is safe to expose.
    super('NOT_IMPLEMENTED', message, { expose: true, ...options });
    this.name = 'NotImplementedError';
  }
}

export class ServiceUnavailableError extends AppError {
  constructor(message = GENERIC_MESSAGES.SERVICE_UNAVAILABLE, options: AppErrorOptions = {}) {
    super('SERVICE_UNAVAILABLE', message, options);
    this.name = 'ServiceUnavailableError';
  }
}

export function isAppError(value: unknown): value is AppError {
  return value instanceof AppError;
}

// ---------------------------------------------------------------------------
// Envelope
// ---------------------------------------------------------------------------

export interface ApiErrorBody {
  code: ErrorCode;
  message: string;
  requestId: string;
  details?: ErrorDetails;
}

export interface ApiErrorEnvelope {
  ok: false;
  error: ApiErrorBody;
}

export interface ApiSuccessEnvelope<T> {
  ok: true;
  data: T;
  requestId: string;
}

export type ApiEnvelope<T> = ApiSuccessEnvelope<T> | ApiErrorEnvelope;

interface ZodLikeIssue {
  path: ReadonlyArray<PropertyKey>;
  message: string;
  code?: string;
}

function isZodLikeError(value: unknown): value is { issues: ZodLikeIssue[] } {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as { name?: unknown }).name === 'ZodError' &&
    Array.isArray((value as { issues?: unknown }).issues)
  );
}

/**
 * Normalise anything thrown into an AppError.
 * Zod errors become VALIDATION_ERROR with path + message only (never the input values).
 */
export function toAppError(error: unknown): AppError {
  if (isAppError(error)) return error;
  if (isZodLikeError(error)) {
    return new ValidationError(undefined, {
      cause: error,
      details: error.issues.map((issue) => ({
        path: issue.path.map((p) => (typeof p === 'symbol' ? p.toString() : p)).join('.'),
        message: issue.message,
        ...(issue.code ? { code: issue.code } : {}),
      })),
    });
  }
  return new AppError('INTERNAL_ERROR', undefined, { cause: error, expose: false });
}

export function toErrorEnvelope(error: unknown, requestId: string): ApiErrorEnvelope {
  const appError = toAppError(error);
  const body: ApiErrorBody = {
    code: appError.code,
    message: appError.publicMessage,
    requestId,
  };
  // Details are only included for exposed (client-caused) errors.
  if (appError.expose && appError.details !== undefined) body.details = appError.details;
  return { ok: false, error: body };
}

export function toSuccessEnvelope<T>(data: T, requestId: string): ApiSuccessEnvelope<T> {
  return { ok: true, data, requestId };
}

export function httpStatusFor(error: unknown): number {
  return toAppError(error).httpStatus;
}
