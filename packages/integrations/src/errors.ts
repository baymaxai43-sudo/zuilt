import { AppError, type ErrorCode } from '@zuilt/errors';

/**
 * Error reasons for M10 (20261231000000_integrations_durable_execution.sql) and the Gmail
 * integration. Database reasons arrive as ZA-coded exceptions with the reason as message.
 */

export type IntegrationErrorReason =
  'gmail_not_configured' | 'invalid_integration' | 'integration_rate_limited';

const REASONS: Record<IntegrationErrorReason, { code: ErrorCode; message: string }> = {
  gmail_not_configured: {
    code: 'SERVICE_UNAVAILABLE',
    message:
      'Gmail is not configured on this deployment yet. Everything else works; emails can be copied and sent by hand.',
  },
  invalid_integration: { code: 'VALIDATION_ERROR', message: 'Check the integration request.' },
  integration_rate_limited: {
    code: 'RATE_LIMITED',
    message: 'Too many connection attempts. Wait a few minutes and try again.',
  },
};

export function integrationError(reason: IntegrationErrorReason, cause?: unknown): AppError {
  const { code, message } = REASONS[reason];
  return new AppError(code, message, { details: { reason }, cause, expose: true });
}

export function fromIntegrationDbError(error: unknown): AppError | null {
  if (typeof error !== 'object' || error === null) return null;
  const { code, message } = error as { code?: unknown; message?: unknown };
  if (typeof code !== 'string' || !code.startsWith('ZA')) return null;
  if (typeof message === 'string' && message in REASONS) {
    return integrationError(message as IntegrationErrorReason, error);
  }
  return null;
}

export async function mapIntegrationDbErrors<T>(promise: Promise<T>): Promise<T> {
  try {
    return await promise;
  } catch (error) {
    throw fromIntegrationDbError(error) ?? error;
  }
}
