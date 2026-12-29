import { createHash } from 'node:crypto';
import type { AiProvider } from '@zuilt/ai';
import { withUserContext, type Sql, type UserActor } from '@zuilt/db';
import { AppError } from '@zuilt/errors';
import type { Logger } from '@zuilt/logger';
import { requireMembership } from '@zuilt/workspaces';
import { identityError, mapIdentityDbErrors } from './errors';
import { ExtractionFailure, structureCv, structurePortfolio } from './extraction/structure';
import {
  EXTENSION_FOR,
  MAX_CV_BYTES,
  sha256,
  UPLOAD_URL_TTL_SECONDS,
  verifyCvFile,
  type CvMimeType,
} from './files';
import {
  fetchPortfolioPage,
  PortfolioFetchError,
  type PortfolioFetchDeps,
} from './portfolio/fetcher';
import { normalisePortfolioUrl, UrlNotAllowedError } from './portfolio/url';
import type { StartCvUploadInput } from './schemas';
import {
  getCv,
  getPortfolioSourceRow,
  getVersionRow,
  getVersionText,
  listPortfolio,
  type CvView,
  type PortfolioSourceView,
} from './service';
import { StorageError, type CvStorage, type SignedUpload } from './storage';
import { extractCvText, TextExtractionError } from './text-extraction';

/**
 * Multi-step CV and portfolio flows. Each external step (storage, text extraction,
 * Gemini, Firecrawl) runs OUTSIDE database transactions; every state change is a
 * single private.* call, so a failure at any point leaves earlier records intact and
 * the version/source carries an explicit status and reason.
 *
 * Runs inside the API request for M4; the durable queue (M10) will run the same
 * functions from the worker.
 */

export interface IdentityDeps {
  sql: Sql;
  actor: UserActor;
  /** null when Supabase Storage is not configured for this deployment. */
  storage: CvStorage | null;
  ai: AiProvider;
  portfolio: PortfolioFetchDeps;
  logger?: Logger;
  now?: () => Date;
}

/** A run stuck in processing/fetching longer than this may be reclaimed. */
export const STALE_RUN_MS = 10 * 60 * 1000;

const tx = <T>(deps: IdentityDeps, fn: Parameters<typeof withUserContext<T>>[2]) =>
  mapIdentityDbErrors(withUserContext(deps.sql, deps.actor, fn));

function requireStorage(deps: IdentityDeps): CvStorage {
  if (!deps.storage) throw identityError('storage_not_configured');
  return deps.storage;
}

export function capabilities(deps: Pick<IdentityDeps, 'storage' | 'ai' | 'portfolio'>) {
  return {
    cvStorage: deps.storage !== null,
    cvExtraction: deps.ai.isConfigured(),
    portfolioFetch: deps.portfolio.adapter.isConfigured(),
  };
}

// ---------------------------------------------------------------------------
// CV upload
// ---------------------------------------------------------------------------

export interface StartedUpload {
  cvId: string;
  versionId: string;
  versionNumber: number;
  upload: SignedUpload & { method: 'PUT'; headers: Record<string, string> };
}

export async function startCvUpload(
  deps: IdentityDeps,
  workspaceId: string,
  input: StartCvUploadInput,
): Promise<StartedUpload> {
  const storage = requireStorage(deps);
  await requireMembership(deps.sql, deps.actor, workspaceId);
  if (input.cvId) await getCv(deps.sql, deps.actor, workspaceId, input.cvId); // 404 across workspaces
  const now = deps.now?.() ?? new Date();
  const expiresAt = new Date(now.getTime() + UPLOAD_URL_TTL_SECONDS * 1000);
  const created = await tx(deps, async (t) => {
    const [row] = await t<
      { cv_id: string; version_id: string; version_number: number; storage_path: string }[]
    >`
      select * from private.create_cv_upload(
        ${workspaceId}, ${input.cvId ?? null}, ${input.title ?? null}, ${input.fileName},
        ${input.mimeType}, ${input.sizeBytes}, ${expiresAt})`;
    return row!;
  });
  let signed: SignedUpload;
  try {
    signed = await storage.createSignedUploadUrl(created.storage_path);
  } catch (error) {
    // Do not leave a dangling pending version behind a URL that was never issued.
    await tx(
      deps,
      (t) => t`select private.reject_cv_upload(${created.version_id}, 'storage_unavailable')`,
    ).catch(() => undefined);
    throw error;
  }
  return {
    cvId: created.cv_id,
    versionId: created.version_id,
    versionNumber: created.version_number,
    upload: {
      ...signed,
      expiresAt: expiresAt.toISOString(),
      method: 'PUT',
      headers: { 'content-type': input.mimeType, 'x-upsert': 'false' },
    },
  };
}

export interface CompletedUpload {
  cv: CvView;
  textExtracted: boolean;
  capabilities: ReturnType<typeof capabilities>;
}

/**
 * The browser finished its PUT. Verify the stored object (size, magic bytes, DOCX
 * structure), then record it and extract its text deterministically.
 */
export async function completeCvUpload(
  deps: IdentityDeps,
  workspaceId: string,
  cvId: string,
  versionId: string,
): Promise<CompletedUpload> {
  const storage = requireStorage(deps);
  await requireMembership(deps.sql, deps.actor, workspaceId);
  const version = await getVersionRow(deps.sql, deps.actor, workspaceId, cvId, versionId);
  if (version.upload_status !== 'pending_upload') throw identityError('upload_not_pending');
  const now = deps.now?.() ?? new Date();

  let bytes: Uint8Array | null;
  try {
    bytes = await storage.download(version.storage_path, MAX_CV_BYTES);
  } catch (error) {
    if (error instanceof StorageError && error.reason === 'file_too_large') {
      await rejectUpload(deps, version.id, version.storage_path, 'file_too_large');
      throw identityError('invalid_file', { detail: 'file_too_large' });
    }
    throw error;
  }
  if (!bytes) {
    if (version.upload_expires_at.getTime() <= now.getTime()) {
      await rejectUpload(deps, version.id, null, 'upload_expired');
      throw identityError('upload_expired');
    }
    throw identityError('upload_missing');
  }
  const check = verifyCvFile(bytes, version.mime_type as CvMimeType);
  if (!check.ok) {
    await rejectUpload(deps, version.id, version.storage_path, check.reason);
    throw identityError('invalid_file', { detail: check.reason });
  }
  await tx(
    deps,
    (t) => t`select private.complete_cv_upload(${version.id}, ${bytes.length}, ${sha256(bytes)})`,
  );
  const textExtracted = await recordText(deps, version.id, bytes, version.mime_type as CvMimeType);
  return {
    cv: await getCv(deps.sql, deps.actor, workspaceId, cvId),
    textExtracted,
    capabilities: capabilities(deps),
  };
}

async function rejectUpload(
  deps: IdentityDeps,
  versionId: string,
  path: string | null,
  reason: string,
) {
  await tx(deps, (t) => t`select private.reject_cv_upload(${versionId}, ${reason})`);
  if (path && deps.storage) {
    await deps.storage
      .remove([path])
      .catch((error: unknown) =>
        deps.logger?.warn('rejected CV object not removed', { versionId, err: error }),
      );
  }
}

async function recordText(
  deps: IdentityDeps,
  versionId: string,
  bytes: Uint8Array,
  mime: CvMimeType,
) {
  try {
    const text = await extractCvText(bytes, mime);
    await tx(deps, (t) => t`select private.record_cv_text(${versionId}, ${text}, ${null})`);
    return true;
  } catch (error) {
    if (!(error instanceof TextExtractionError)) throw error;
    await tx(deps, (t) => t`select private.record_cv_text(${versionId}, ${null}, ${error.reason})`);
    return false;
  }
}

// ---------------------------------------------------------------------------
// CV extraction (AI structuring)
// ---------------------------------------------------------------------------

export interface ExtractionOutcome {
  cv: CvView;
  factCount: number;
}

export async function extractCvVersion(
  deps: IdentityDeps,
  workspaceId: string,
  cvId: string,
  versionId: string,
): Promise<ExtractionOutcome> {
  await requireMembership(deps.sql, deps.actor, workspaceId);
  let version = await getVersionRow(deps.sql, deps.actor, workspaceId, cvId, versionId);
  if (version.upload_status !== 'uploaded') throw identityError('version_not_ready');

  // Retry deterministic text extraction first when it never ran or failed before.
  if (version.extraction_status === 'not_started' || version.extraction_status === 'text_failed') {
    const storage = requireStorage(deps);
    const bytes = await storage.download(version.storage_path, MAX_CV_BYTES);
    if (!bytes) throw identityError('version_not_ready');
    await recordText(deps, version.id, bytes, version.mime_type as CvMimeType);
    version = await getVersionRow(deps.sql, deps.actor, workspaceId, cvId, versionId);
    if (version.extraction_status !== 'text_extracted') {
      throw identityError('extraction_failed', {
        detail: version.extraction_error ?? 'text_unreadable',
      });
    }
  }

  // Honest "not configured": nothing is claimed, changed or guessed.
  if (!deps.ai.isConfigured()) throw identityError('extraction_not_configured');

  const now = deps.now?.() ?? new Date();
  await tx(
    deps,
    (t) =>
      t`select private.claim_cv_extraction(${version.id}, ${new Date(now.getTime() - STALE_RUN_MS)})`,
  );
  const text = await getVersionText(deps.sql, deps.actor, version.id);

  let result: Awaited<ReturnType<typeof structureCv>>;
  try {
    if (!text) throw new ExtractionFailure('text_missing');
    result = await structureCv(deps.ai, text);
  } catch (error) {
    const reason = error instanceof ExtractionFailure ? error.reason : 'internal_error';
    await failExtraction(deps, version.id, reason);
    throw identityError('extraction_failed', { cause: error, detail: reason });
  }

  let count: number;
  try {
    count = await tx(deps, async (t) => {
      const [row] = await t<{ n: number }[]>`
        select private.record_cv_extraction(${version.id}, ${t.json(result.facts as never)}, ${result.model}) as n`;
      return row!.n;
    });
  } catch (error) {
    // The transaction rolled back: earlier facts are untouched. Record the failure.
    await failExtraction(deps, version.id, 'storage_error');
    throw error instanceof AppError && error.code === 'UPSTREAM_ERROR'
      ? identityError('extraction_failed', { cause: error, detail: 'invalid_extraction' })
      : error;
  }
  deps.logger?.info('cv extraction stored', { versionId: version.id, facts: count });
  return { cv: await getCv(deps.sql, deps.actor, workspaceId, cvId), factCount: count };
}

export interface UsedCv {
  cv: CvView;
  /** What happened to the reading step. */
  extraction: 'done' | 'already_done' | 'not_configured' | 'failed';
  /** Why reading failed (a slug), when it did. */
  reason: string | null;
  /** Facts from this version now in the member's profile. */
  accepted: number;
}

/**
 * Use an uploaded CV straight away (one-flow chat, 2026-12-29): read it (when reading is
 * configured and it has not been read yet), then put every fact read from this version into
 * the member's profile with no review step — the member chose to upload it. Each fact is
 * accepted through the same audited database function a manual review uses
 * (`profile.fact_accepted`). Facts the member already rejected stay rejected. Never throws for
 * a reading problem: the outcome says what happened, so the chat can say it plainly.
 */
export async function useCvVersion(
  deps: IdentityDeps,
  workspaceId: string,
  cvId: string,
  versionId: string,
): Promise<UsedCv> {
  await requireMembership(deps.sql, deps.actor, workspaceId);
  const version = await getVersionRow(deps.sql, deps.actor, workspaceId, cvId, versionId);
  if (version.upload_status !== 'uploaded') throw identityError('version_not_ready');

  let extraction: UsedCv['extraction'] = 'already_done';
  let reason: string | null = null;
  if (version.extraction_status !== 'succeeded') {
    if (!deps.ai.isConfigured()) {
      extraction = 'not_configured';
    } else {
      try {
        await extractCvVersion(deps, workspaceId, cvId, versionId);
        extraction = 'done';
      } catch (error) {
        if (!(error instanceof AppError) || error.code === 'INTERNAL_ERROR') throw error;
        extraction = 'failed';
        const detail = (error.details as { detail?: unknown; reason?: unknown } | undefined)
          ?.detail;
        reason = typeof detail === 'string' ? detail : 'extraction_failed';
      }
    }
  }

  const accepted = await tx(deps, async (t) => {
    const pending = await t<{ id: string }[]>`
      select id from public.professional_facts
      where workspace_id = ${workspaceId} and source_cv_version_id = ${versionId}
        and verification_status = 'ai_extracted_unverified' and rejected_at is null
        and scope <> 'campaign'
      order by created_at, id`;
    for (const f of pending) {
      await t`select private.review_professional_fact(${f.id}, 'accept')`;
    }
    return pending.length;
  });
  deps.logger?.info('cv used from chat', { versionId, extraction, accepted });
  return { cv: await getCv(deps.sql, deps.actor, workspaceId, cvId), extraction, reason, accepted };
}

async function failExtraction(deps: IdentityDeps, versionId: string, reason: string) {
  const safe = /^[a-z_]{1,64}$/.test(reason) ? reason : 'internal_error';
  await tx(deps, (t) => t`select private.fail_cv_extraction(${versionId}, ${safe})`).catch(
    (error: unknown) =>
      deps.logger?.error('could not record extraction failure', { versionId, err: error }),
  );
}

export async function cvDownloadUrl(
  deps: IdentityDeps,
  workspaceId: string,
  cvId: string,
  versionId: string,
): Promise<{ url: string; expiresInSeconds: number }> {
  const storage = requireStorage(deps);
  await requireMembership(deps.sql, deps.actor, workspaceId);
  const version = await getVersionRow(deps.sql, deps.actor, workspaceId, cvId, versionId);
  if (version.upload_status !== 'uploaded') throw identityError('version_not_ready');
  const ext = EXTENSION_FOR[version.mime_type as CvMimeType];
  const name = version.original_filename.toLowerCase().endsWith(`.${ext}`)
    ? version.original_filename
    : `${version.original_filename}.${ext}`;
  const expiresInSeconds = 60;
  return {
    url: await storage.createSignedDownloadUrl(version.storage_path, expiresInSeconds, name),
    expiresInSeconds,
  };
}

export async function deleteCv(
  deps: IdentityDeps,
  workspaceId: string,
  cvId: string,
): Promise<{ deleted: true; filesRemoved: boolean }> {
  await getCv(deps.sql, deps.actor, workspaceId, cvId); // 404 across workspaces
  const paths = await tx(deps, async (t) => {
    const rows = await t<
      { storage_path: string }[]
    >`select storage_path from private.delete_cv(${cvId})`;
    return rows.map((r) => r.storage_path);
  });
  // Records are gone (committed). Removing the objects is best-effort: an object left
  // behind is unreachable (no version references it) and is reported for cleanup.
  let filesRemoved = true;
  if (paths.length && deps.storage) {
    try {
      await deps.storage.remove(paths);
    } catch (error) {
      filesRemoved = false;
      deps.logger?.warn('cv objects not removed', { cvId, objects: paths.length, err: error });
    }
  } else if (paths.length) {
    filesRemoved = false;
  }
  return { deleted: true, filesRemoved };
}

// ---------------------------------------------------------------------------
// Portfolio
// ---------------------------------------------------------------------------

export async function addPortfolioSource(
  deps: IdentityDeps,
  workspaceId: string,
  rawUrl: string,
): Promise<PortfolioSourceView> {
  await requireMembership(deps.sql, deps.actor, workspaceId);
  let normalised;
  try {
    normalised = normalisePortfolioUrl(rawUrl);
  } catch (error) {
    if (error instanceof UrlNotAllowedError) {
      throw identityError('invalid_portfolio_url', { detail: error.reason });
    }
    throw error;
  }
  const id = await tx(deps, async (t) => {
    const [row] = await t<{ id: string }[]>`
      select private.add_portfolio_source(${workspaceId}, ${normalised.url}, ${normalised.host}) as id`;
    return row!.id;
  });
  const sources = await listPortfolio(deps.sql, deps.actor, workspaceId);
  return sources.find((s) => s.id === id)!;
}

export interface PortfolioOutcome {
  source: PortfolioSourceView;
  /** False when the page was fetched but AI extraction is not configured. */
  extracted: boolean;
  suggestions: number;
}

/** Fetch (SSRF-guarded, robots-aware) and extract a portfolio page into suggestions. */
export async function fetchAndExtractPortfolio(
  deps: IdentityDeps,
  workspaceId: string,
  sourceId: string,
): Promise<PortfolioOutcome> {
  await requireMembership(deps.sql, deps.actor, workspaceId);
  const source = await getPortfolioSourceRow(deps.sql, deps.actor, workspaceId, sourceId);
  if (!deps.portfolio.adapter.isConfigured()) throw identityError('portfolio_fetch_not_configured');

  const now = deps.now?.() ?? new Date();
  const staleBefore = new Date(now.getTime() - STALE_RUN_MS);
  await tx(deps, (t) => t`select private.claim_portfolio_source(${sourceId}, ${staleBefore})`);

  let page;
  try {
    page = await fetchPortfolioPage(source.url, deps.portfolio);
  } catch (error) {
    const reason = error instanceof PortfolioFetchError ? error.reason : 'fetch_failed';
    const status = reason === 'blocked_by_robots' ? 'blocked' : 'failed';
    await tx(
      deps,
      (t) => t`select private.fail_portfolio_source(${sourceId}, ${status}, ${reason})`,
    );
    throw identityError('portfolio_fetch_failed', { cause: error, detail: reason });
  }
  const contentHash = createHash('sha256').update(page.text).digest();
  await tx(
    deps,
    (t) =>
      t`select private.record_portfolio_fetch(${sourceId}, ${page.finalUrl}, ${page.text}, ${contentHash})`,
  );

  if (!deps.ai.isConfigured()) {
    return {
      source: await sourceView(deps, workspaceId, sourceId),
      extracted: false,
      suggestions: 0,
    };
  }

  await tx(deps, (t) => t`select private.claim_portfolio_source(${sourceId}, ${staleBefore})`);
  let structured: Awaited<ReturnType<typeof structurePortfolio>>;
  try {
    structured = await structurePortfolio(deps.ai, page.text);
  } catch (error) {
    const reason = error instanceof ExtractionFailure ? error.reason : 'internal_error';
    await tx(
      deps,
      (t) => t`select private.fail_portfolio_source(${sourceId}, 'failed', ${reason})`,
    );
    throw identityError('extraction_failed', { cause: error, detail: reason });
  }
  let suggestions: number;
  try {
    suggestions = await tx(deps, async (t) => {
      const [row] = await t<{ n: number }[]>`
        select private.record_portfolio_extraction(${sourceId}, ${t.json(structured.projects as never)},
          ${t.json(structured.facts as never)}, ${structured.model}) as n`;
      return row!.n;
    });
  } catch (error) {
    await tx(
      deps,
      (t) => t`select private.fail_portfolio_source(${sourceId}, 'failed', 'storage_error')`,
    ).catch(() => undefined);
    throw error;
  }
  return { source: await sourceView(deps, workspaceId, sourceId), extracted: true, suggestions };
}

async function sourceView(deps: IdentityDeps, workspaceId: string, sourceId: string) {
  const sources = await listPortfolio(deps.sql, deps.actor, workspaceId);
  return sources.find((s) => s.id === sourceId)!;
}
