import { AppError, type ErrorCode } from '@zuilt/errors';
import { fromDatabaseError as fromWorkspaceDbError } from '@zuilt/workspaces';

/**
 * Error reasons for M4 (SQL functions in 20261225300000_identity_cv_library.sql use
 * the same ZA-class contract as M2/M3). Shared reasons (workspace_not_found,
 * forbidden, not_authenticated) fall through to the workspaces mapping.
 */

export type IdentityErrorReason =
  | 'cv_not_found'
  | 'cv_version_not_found'
  | 'fact_not_found'
  | 'portfolio_source_not_found'
  | 'portfolio_project_not_found'
  | 'upload_not_pending'
  | 'upload_expired'
  | 'upload_missing'
  | 'version_not_ready'
  | 'extraction_in_progress'
  | 'extraction_not_running'
  | 'fact_already_reviewed'
  | 'portfolio_source_exists'
  | 'portfolio_fetch_in_progress'
  | 'portfolio_project_duplicate'
  | 'limit_reached'
  | 'invalid_fact'
  | 'invalid_cv'
  | 'invalid_upload'
  | 'invalid_file'
  | 'invalid_portfolio_url'
  | 'invalid_extraction'
  | 'extraction_not_configured'
  | 'portfolio_fetch_not_configured'
  | 'storage_not_configured'
  | 'extraction_failed'
  | 'portfolio_fetch_failed';

const REASONS: Record<IdentityErrorReason, { code: ErrorCode; message: string }> = {
  cv_not_found: { code: 'NOT_FOUND', message: 'CV not found.' },
  cv_version_not_found: { code: 'NOT_FOUND', message: 'CV version not found.' },
  fact_not_found: { code: 'NOT_FOUND', message: 'That information was not found.' },
  portfolio_source_not_found: { code: 'NOT_FOUND', message: 'Portfolio link not found.' },
  portfolio_project_not_found: { code: 'NOT_FOUND', message: 'Project not found.' },
  upload_not_pending: { code: 'CONFLICT', message: 'This upload has already been processed.' },
  upload_expired: { code: 'CONFLICT', message: 'This upload expired. Start the upload again.' },
  upload_missing: {
    code: 'CONFLICT',
    message: 'The file has not arrived in storage yet. Finish the upload, then try again.',
  },
  version_not_ready: {
    code: 'CONFLICT',
    message: 'This CV version is not ready for that yet.',
  },
  extraction_in_progress: { code: 'CONFLICT', message: 'Extraction is already running.' },
  extraction_not_running: { code: 'CONFLICT', message: 'No extraction is running.' },
  fact_already_reviewed: { code: 'CONFLICT', message: 'This has already been reviewed.' },
  portfolio_source_exists: { code: 'CONFLICT', message: 'That link is already saved.' },
  portfolio_fetch_in_progress: { code: 'CONFLICT', message: 'That link is already being read.' },
  portfolio_project_duplicate: {
    code: 'CONFLICT',
    message: 'A confirmed project with that name already exists.',
  },
  limit_reached: { code: 'CONFLICT', message: 'This workspace has reached its limit for that.' },
  invalid_fact: { code: 'VALIDATION_ERROR', message: 'Check the information and try again.' },
  invalid_cv: { code: 'VALIDATION_ERROR', message: 'Check the CV details and try again.' },
  invalid_upload: { code: 'VALIDATION_ERROR', message: 'Upload a PDF or DOCX file up to 10 MB.' },
  invalid_file: {
    code: 'VALIDATION_ERROR',
    message: 'The file is not a valid PDF or DOCX document, or does not match its type.',
  },
  invalid_portfolio_url: {
    code: 'VALIDATION_ERROR',
    message: 'Enter a public web address (https://…) of your portfolio.',
  },
  invalid_extraction: { code: 'UPSTREAM_ERROR', message: 'Extraction produced unusable data.' },
  extraction_not_configured: {
    code: 'SERVICE_UNAVAILABLE',
    message:
      'AI extraction is not configured on this deployment (GEMINI_API_KEY is missing). Nothing was extracted; you can still add information yourself.',
  },
  portfolio_fetch_not_configured: {
    code: 'SERVICE_UNAVAILABLE',
    message:
      'Portfolio reading is not configured on this deployment (FIRECRAWL_API_KEY is missing). Your link is saved; add project details yourself for now.',
  },
  storage_not_configured: {
    code: 'SERVICE_UNAVAILABLE',
    message: 'File storage is not configured on this deployment.',
  },
  extraction_failed: {
    code: 'UPSTREAM_ERROR',
    message: 'Extraction failed. Your existing information was not changed.',
  },
  portfolio_fetch_failed: {
    code: 'UPSTREAM_ERROR',
    message: 'The portfolio could not be read. Your existing information was not changed.',
  },
};

export function identityError(
  reason: IdentityErrorReason,
  options: { cause?: unknown; detail?: string } = {},
): AppError {
  const { code, message } = REASONS[reason];
  return new AppError(code, message, {
    details: options.detail ? { reason, detail: options.detail } : { reason },
    cause: options.cause,
    expose: true,
  });
}

export function fromIdentityDbError(error: unknown): AppError | null {
  if (typeof error !== 'object' || error === null) return null;
  const { code, message } = error as { code?: unknown; message?: unknown };
  if (typeof code !== 'string' || !code.startsWith('ZA')) return null;
  if (typeof message === 'string' && message in REASONS) {
    return identityError(message as IdentityErrorReason, { cause: error });
  }
  return fromWorkspaceDbError(error);
}

export async function mapIdentityDbErrors<T>(promise: Promise<T>): Promise<T> {
  try {
    return await promise;
  } catch (error) {
    throw fromIdentityDbError(error) ?? error;
  }
}
