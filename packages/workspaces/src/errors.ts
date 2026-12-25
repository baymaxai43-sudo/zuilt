import { AppError, type ErrorCode } from '@zuilt/errors';

/**
 * Maps the error contract of the private.* SQL functions (SQLSTATE class "ZA", see
 * supabase/migrations/20261225100000_auth_workspaces.sql and
 * 20261225200000_workspace_management.sql) to typed AppErrors.
 *
 * The SQL message is a stable machine reason (e.g. `invitation_expired`). Only
 * reasons in the allow-list below are surfaced to clients, as `details.reason`,
 * together with a fixed human message. Anything else is rethrown unchanged.
 */

export type WorkspaceErrorReason =
  | 'not_authenticated'
  | 'forbidden'
  | 'email_not_confirmed'
  | 'invitation_email_mismatch'
  | 'workspace_not_found'
  | 'invitation_not_found'
  | 'already_member'
  | 'invitation_used'
  | 'invitation_revoked'
  | 'invitation_expired'
  | 'invalid_workspace_name'
  | 'invalid_invitation_role'
  | 'invalid_invitation_email'
  | 'invalid_invitation_token'
  | 'invalid_invitation_expiry'
  | 'member_not_found'
  | 'last_owner'
  | 'cannot_remove_self'
  | 'already_owner'
  | 'cannot_transfer_to_self'
  | 'invalid_member_role'
  | 'workspace_name_mismatch';

const REASONS: Record<WorkspaceErrorReason, { code: ErrorCode; message: string }> = {
  not_authenticated: { code: 'UNAUTHENTICATED', message: 'Authentication is required.' },
  forbidden: {
    code: 'FORBIDDEN',
    message: 'You do not have permission to perform this action.',
  },
  email_not_confirmed: {
    code: 'FORBIDDEN',
    message: 'Confirm your email address before joining a workspace.',
  },
  invitation_email_mismatch: {
    code: 'FORBIDDEN',
    message: 'This invitation was sent to a different email address.',
  },
  workspace_not_found: { code: 'NOT_FOUND', message: 'Workspace not found.' },
  invitation_not_found: {
    code: 'NOT_FOUND',
    message: 'This invitation link is not valid.',
  },
  already_member: {
    code: 'CONFLICT',
    message: 'That person is already a member of this workspace.',
  },
  invitation_used: { code: 'CONFLICT', message: 'This invitation has already been used.' },
  invitation_revoked: { code: 'CONFLICT', message: 'This invitation has been withdrawn.' },
  invitation_expired: { code: 'CONFLICT', message: 'This invitation has expired.' },
  invalid_workspace_name: { code: 'VALIDATION_ERROR', message: 'Enter a workspace name.' },
  invalid_invitation_role: { code: 'VALIDATION_ERROR', message: 'Choose admin or member.' },
  invalid_invitation_email: { code: 'VALIDATION_ERROR', message: 'Enter a valid email address.' },
  invalid_invitation_token: { code: 'VALIDATION_ERROR', message: 'The request is invalid.' },
  invalid_invitation_expiry: { code: 'VALIDATION_ERROR', message: 'The request is invalid.' },
  member_not_found: {
    code: 'NOT_FOUND',
    message: 'That person is not a member of this workspace.',
  },
  last_owner: {
    code: 'CONFLICT',
    message:
      'A workspace needs at least one owner. Make another member an owner first, or delete the workspace.',
  },
  cannot_remove_self: {
    code: 'CONFLICT',
    message: 'You cannot remove yourself. Leave the workspace instead.',
  },
  already_owner: { code: 'CONFLICT', message: 'That person is already an owner.' },
  cannot_transfer_to_self: { code: 'CONFLICT', message: 'Choose another member.' },
  invalid_member_role: { code: 'VALIDATION_ERROR', message: 'Choose owner, admin or member.' },
  workspace_name_mismatch: {
    code: 'VALIDATION_ERROR',
    message: 'Type the workspace name exactly to confirm.',
  },
};

export function workspaceError(reason: WorkspaceErrorReason, cause?: unknown): AppError {
  const { code, message } = REASONS[reason];
  return new AppError(code, message, { details: { reason }, cause, expose: true });
}

interface PgLikeError {
  code?: unknown;
  message?: unknown;
}

/** If `error` is a ZA-class SQL error with a known reason, return the AppError; else null. */
export function fromDatabaseError(error: unknown): AppError | null {
  if (typeof error !== 'object' || error === null) return null;
  const { code, message } = error as PgLikeError;
  if (typeof code !== 'string' || !code.startsWith('ZA')) return null;
  if (typeof message === 'string' && message in REASONS) {
    return workspaceError(message as WorkspaceErrorReason, error);
  }
  return new AppError('INTERNAL_ERROR', undefined, { cause: error, expose: false });
}

/** Await `promise`, translating ZA-class database errors into AppErrors. */
export async function mapDbErrors<T>(promise: Promise<T>): Promise<T> {
  try {
    return await promise;
  } catch (error) {
    throw fromDatabaseError(error) ?? error;
  }
}
