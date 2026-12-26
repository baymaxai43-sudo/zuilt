import { withUserContext, type Sql, type Tx, type UserActor } from '@zuilt/db';
import { requireMembership, type WorkspaceRole } from '@zuilt/workspaces';
import { identityError, mapIdentityDbErrors } from './errors';
import {
  factLabel,
  parseFactValue,
  type FactCategory,
  type FactSource,
  type VerificationStatus,
} from './facts';
import type { AddFactInput, UpdateCvInput } from './schemas';

/**
 * Professional identity, CV library and portfolio services: reads under RLS and
 * writes through the private.* functions (all inside withUserContext). Callers run
 * `requireMembership` first for clean 404/403s; the database re-checks everything.
 */

const iso = (v: Date | string | null | undefined): string | null =>
  v === null || v === undefined ? null : new Date(v).toISOString();

const call = <T>(sql: Sql, actor: UserActor, fn: (tx: Tx) => Promise<T>) =>
  mapIdentityDbErrors(withUserContext(sql, actor, fn));

// ---------------------------------------------------------------------------
// Facts
// ---------------------------------------------------------------------------

export interface FactView {
  id: string;
  category: FactCategory;
  value: Record<string, unknown>;
  label: string;
  source: FactSource;
  sourceLabel: string | null;
  sourceCvVersionId: string | null;
  sourcePortfolioSourceId: string | null;
  /** `campaign` facts belong to one campaign (campaignId) and never show in the profile. */
  scope: FactScope;
  campaignId: string | null;
  verificationStatus: VerificationStatus;
  /** Present only for AI-extracted facts. */
  confidence: number | null;
  evidence: string | null;
  /** The extracted value before a user corrected it. */
  originalValue: Record<string, unknown> | null;
  rejected: boolean;
  reviewedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export type FactScope = 'workspace' | 'professional_identity' | 'campaign';

export interface FactRow {
  id: string;
  category: FactCategory;
  value: Record<string, unknown>;
  source: FactSource;
  source_label: string | null;
  source_cv_version_id: string | null;
  source_portfolio_source_id: string | null;
  scope: FactScope;
  campaign_id: string | null;
  verification_status: VerificationStatus;
  confidence: string | null;
  evidence: string | null;
  original_value: Record<string, unknown> | null;
  rejected_at: Date | null;
  reviewed_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

export function toFact(r: FactRow): FactView {
  return {
    id: r.id,
    category: r.category,
    value: r.value,
    label: factLabel(r.category, r.value),
    source: r.source,
    sourceLabel: r.source_label,
    sourceCvVersionId: r.source_cv_version_id,
    sourcePortfolioSourceId: r.source_portfolio_source_id,
    scope: r.scope,
    campaignId: r.campaign_id ?? null,
    verificationStatus: r.verification_status,
    confidence: r.confidence === null ? null : Number(r.confidence),
    evidence: r.evidence,
    originalValue: r.original_value,
    rejected: r.rejected_at !== null,
    reviewedAt: iso(r.reviewed_at),
    createdAt: iso(r.created_at)!,
    updatedAt: iso(r.updated_at)!,
  };
}

export interface ProfileView {
  workspaceId: string;
  identityId: string | null;
  /** User-provided and user-verified facts: the professional identity. */
  facts: FactView[];
  /** AI-extracted suggestions awaiting review. Never treated as verified. */
  pending: FactView[];
}

export async function getProfile(
  sql: Sql,
  actor: UserActor,
  workspaceId: string,
): Promise<ProfileView> {
  await requireMembership(sql, actor, workspaceId);
  return call(sql, actor, async (tx) => {
    const [identity] = await tx<{ id: string }[]>`
      select id from public.professional_identities where workspace_id = ${workspaceId}`;
    const rows = await tx<FactRow[]>`
      select * from public.professional_facts
      where workspace_id = ${workspaceId} and rejected_at is null and scope <> 'campaign'
      order by category, created_at`;
    const facts = rows.map(toFact);
    return {
      workspaceId,
      identityId: identity?.id ?? null,
      facts: facts.filter((f) => f.verificationStatus !== 'ai_extracted_unverified'),
      pending: facts.filter((f) => f.verificationStatus === 'ai_extracted_unverified'),
    };
  });
}

async function loadFact(tx: Tx, factId: string): Promise<FactView> {
  const [row] = await tx<FactRow[]>`select * from public.professional_facts where id = ${factId}`;
  if (!row) throw identityError('fact_not_found');
  return toFact(row);
}

/** The fact, if it exists in this workspace (RLS hides other workspaces). */
async function factInWorkspace(sql: Sql, actor: UserActor, workspaceId: string, factId: string) {
  const fact = await call(sql, actor, async (tx) => {
    const [row] = await tx<FactRow[]>`
      select * from public.professional_facts
      where id = ${factId} and workspace_id = ${workspaceId} and scope <> 'campaign'`;
    return row ? toFact(row) : null;
  });
  if (!fact) throw identityError('fact_not_found');
  return fact;
}

export async function addFact(
  sql: Sql,
  actor: UserActor,
  workspaceId: string,
  input: AddFactInput,
): Promise<FactView> {
  await requireMembership(sql, actor, workspaceId);
  return call(sql, actor, async (tx) => {
    const [row] = await tx<{ id: string }[]>`
      select private.add_professional_fact(${workspaceId}, ${input.category}, ${tx.json(input.value as never)}) as id`;
    return loadFact(tx, row!.id);
  });
}

export async function editFact(
  sql: Sql,
  actor: UserActor,
  workspaceId: string,
  factId: string,
  value: Record<string, unknown>,
): Promise<FactView> {
  await requireMembership(sql, actor, workspaceId);
  const fact = await factInWorkspace(sql, actor, workspaceId, factId);
  let parsed: Record<string, unknown>;
  try {
    parsed = parseFactValue(fact.category, value);
  } catch (error) {
    throw identityError('invalid_fact', { cause: error });
  }
  return call(sql, actor, async (tx) => {
    await tx`select private.update_professional_fact(${factId}, ${tx.json(parsed as never)})`;
    return loadFact(tx, factId);
  });
}

export async function reviewFact(
  sql: Sql,
  actor: UserActor,
  workspaceId: string,
  factId: string,
  decision: 'accept' | 'reject',
): Promise<FactView> {
  await requireMembership(sql, actor, workspaceId);
  await factInWorkspace(sql, actor, workspaceId, factId);
  return call(sql, actor, async (tx) => {
    await tx`select private.review_professional_fact(${factId}, ${decision})`;
    return loadFact(tx, factId);
  });
}

export async function deleteFact(sql: Sql, actor: UserActor, workspaceId: string, factId: string) {
  await requireMembership(sql, actor, workspaceId);
  await factInWorkspace(sql, actor, workspaceId, factId);
  await call(sql, actor, (tx) => tx`select private.delete_professional_fact(${factId})`);
}

// ---------------------------------------------------------------------------
// CVs
// ---------------------------------------------------------------------------

export interface CvVersionView {
  id: string;
  cvId: string;
  versionNumber: number;
  originalFilename: string;
  mimeType: string;
  sizeBytes: number | null;
  uploadStatus: 'pending_upload' | 'uploaded' | 'rejected';
  uploadError: string | null;
  extractionStatus:
    'not_started' | 'text_extracted' | 'text_failed' | 'processing' | 'succeeded' | 'failed';
  extractionError: string | null;
  extractedTextChars: number | null;
  extractedFactCount: number | null;
  extractionModel: string | null;
  extractedAt: string | null;
  uploadedAt: string | null;
  createdAt: string;
  isCurrent: boolean;
}

export interface CvView {
  id: string;
  title: string;
  description: string | null;
  targetRoles: string[];
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
  currentVersion: CvVersionView | null;
  versions: CvVersionView[];
  /** Whether the caller may delete it (owner/admin, or the member who created it). */
  canDelete: boolean;
}

interface CvRow {
  id: string;
  title: string;
  description: string | null;
  target_roles: string[];
  current_version_id: string | null;
  created_by: string | null;
  created_at: Date;
  updated_at: Date;
}

export interface CvVersionRow {
  id: string;
  cv_id: string;
  workspace_id: string;
  version_number: number;
  storage_path: string;
  original_filename: string;
  mime_type: string;
  size_bytes: string | null;
  upload_status: CvVersionView['uploadStatus'];
  upload_error: string | null;
  upload_expires_at: Date;
  extraction_status: CvVersionView['extractionStatus'];
  extraction_error: string | null;
  text_chars: number | null;
  extracted_fact_count: number | null;
  extraction_model: string | null;
  extracted_at: Date | null;
  extraction_started_at: Date | null;
  uploaded_at: Date | null;
  created_by: string | null;
  created_at: Date;
}

const VERSION_COLUMNS = (tx: Tx) => tx`
  id, cv_id, workspace_id, version_number, storage_path, original_filename, mime_type, size_bytes,
  upload_status, upload_error, upload_expires_at, extraction_status, extraction_error,
  char_length(extracted_text) as text_chars, extracted_fact_count, extraction_model, extracted_at,
  extraction_started_at, uploaded_at, created_by, created_at`;

function toVersion(r: CvVersionRow, currentId: string | null): CvVersionView {
  return {
    id: r.id,
    cvId: r.cv_id,
    versionNumber: r.version_number,
    originalFilename: r.original_filename,
    mimeType: r.mime_type,
    sizeBytes: r.size_bytes === null ? null : Number(r.size_bytes),
    uploadStatus: r.upload_status,
    uploadError: r.upload_error,
    extractionStatus: r.extraction_status,
    extractionError: r.extraction_error,
    extractedTextChars: r.text_chars,
    extractedFactCount: r.extracted_fact_count,
    extractionModel: r.extraction_model,
    extractedAt: iso(r.extracted_at),
    uploadedAt: iso(r.uploaded_at),
    createdAt: iso(r.created_at)!,
    isCurrent: r.id === currentId,
  };
}

function canDeleteOwned(role: WorkspaceRole, createdBy: string | null, userId: string) {
  return role !== 'member' || createdBy === userId;
}

async function loadCvs(
  tx: Tx,
  workspaceId: string,
  role: WorkspaceRole,
  userId: string,
  cvId?: string,
) {
  const cvs = await tx<CvRow[]>`
    select id, title, description, target_roles, current_version_id, created_by, created_at, updated_at
    from public.cvs where workspace_id = ${workspaceId} ${cvId ? tx`and id = ${cvId}` : tx``}
    order by created_at desc`;
  if (cvs.length === 0) return [];
  const versions = await tx<CvVersionRow[]>`
    select ${VERSION_COLUMNS(tx)} from public.cv_versions
    where cv_id in ${tx(cvs.map((c) => c.id))}
    order by version_number desc`;
  return cvs.map((c): CvView => {
    const own = versions
      .filter((v) => v.cv_id === c.id)
      .map((v) => toVersion(v, c.current_version_id));
    return {
      id: c.id,
      title: c.title,
      description: c.description,
      targetRoles: c.target_roles,
      createdBy: c.created_by,
      createdAt: iso(c.created_at)!,
      updatedAt: iso(c.updated_at)!,
      currentVersion: own.find((v) => v.isCurrent) ?? null,
      versions: own,
      canDelete: canDeleteOwned(role, c.created_by, userId),
    };
  });
}

export async function listCvs(sql: Sql, actor: UserActor, workspaceId: string): Promise<CvView[]> {
  const m = await requireMembership(sql, actor, workspaceId);
  return call(sql, actor, (tx) => loadCvs(tx, workspaceId, m.role, actor.userId));
}

export async function getCv(
  sql: Sql,
  actor: UserActor,
  workspaceId: string,
  cvId: string,
): Promise<CvView> {
  const m = await requireMembership(sql, actor, workspaceId);
  const [cv] = await call(sql, actor, (tx) => loadCvs(tx, workspaceId, m.role, actor.userId, cvId));
  if (!cv) throw identityError('cv_not_found');
  return cv;
}

/** Raw version row (with storage path), scoped to workspace + CV. 404 otherwise. */
export async function getVersionRow(
  sql: Sql,
  actor: UserActor,
  workspaceId: string,
  cvId: string,
  versionId: string,
): Promise<CvVersionRow> {
  const row = await call(sql, actor, async (tx) => {
    const [r] = await tx<CvVersionRow[]>`
      select ${VERSION_COLUMNS(tx)} from public.cv_versions
      where id = ${versionId} and cv_id = ${cvId} and workspace_id = ${workspaceId}`;
    return r;
  });
  if (!row) throw identityError('cv_version_not_found');
  return row;
}

export async function getVersionText(
  sql: Sql,
  actor: UserActor,
  versionId: string,
): Promise<string | null> {
  return call(sql, actor, async (tx) => {
    const [r] = await tx<{ extracted_text: string | null }[]>`
      select extracted_text from public.cv_versions where id = ${versionId}`;
    return r?.extracted_text ?? null;
  });
}

export async function updateCv(
  sql: Sql,
  actor: UserActor,
  workspaceId: string,
  cvId: string,
  input: UpdateCvInput,
): Promise<CvView> {
  await getCv(sql, actor, workspaceId, cvId); // 404 across workspaces
  await call(
    sql,
    actor,
    (
      tx,
    ) => tx`select private.update_cv(${cvId}, ${input.title ?? null}, ${input.description ?? null},
                 ${input.targetRoles ?? null}::text[])`,
  );
  return getCv(sql, actor, workspaceId, cvId);
}

// ---------------------------------------------------------------------------
// Portfolio
// ---------------------------------------------------------------------------

export interface PortfolioProjectView {
  id: string;
  sourceId: string;
  name: string;
  description: string | null;
  url: string | null;
  technologies: string[];
  role: string | null;
  evidence: string | null;
  confidence: number | null;
  status: 'suggested' | 'confirmed' | 'rejected';
  duplicateOf: string | null;
  reviewedAt: string | null;
  createdAt: string;
}

export interface PortfolioSourceView {
  id: string;
  url: string;
  host: string;
  status: 'added' | 'fetching' | 'fetched' | 'extracted' | 'failed' | 'blocked';
  lastError: string | null;
  finalUrl: string | null;
  hasContent: boolean;
  fetchedAt: string | null;
  extractedAt: string | null;
  reuseAuthorized: boolean;
  reuseAuthorizedAt: string | null;
  createdAt: string;
  canDelete: boolean;
  projects: PortfolioProjectView[];
}

interface SourceRow {
  id: string;
  url: string;
  host: string;
  status: PortfolioSourceView['status'];
  last_error: string | null;
  final_url: string | null;
  has_content: boolean;
  fetched_at: Date | null;
  extracted_at: Date | null;
  reuse_authorized: boolean;
  reuse_authorized_at: Date | null;
  created_by: string | null;
  created_at: Date;
  fetch_started_at: Date | null;
}

interface ProjectRow {
  id: string;
  source_id: string;
  name: string;
  description: string | null;
  url: string | null;
  technologies: string[];
  role: string | null;
  evidence: string | null;
  confidence: string | null;
  status: PortfolioProjectView['status'];
  duplicate_of: string | null;
  reviewed_at: Date | null;
  created_at: Date;
}

export async function listPortfolio(
  sql: Sql,
  actor: UserActor,
  workspaceId: string,
): Promise<PortfolioSourceView[]> {
  const m = await requireMembership(sql, actor, workspaceId);
  return call(sql, actor, async (tx) => {
    const sources = await tx<SourceRow[]>`
      select id, url, host, status, last_error, final_url, fetched_text is not null as has_content,
             fetched_at, extracted_at, reuse_authorized, reuse_authorized_at, created_by, created_at,
             fetch_started_at
      from public.portfolio_sources where workspace_id = ${workspaceId} order by created_at`;
    const projects = await tx<ProjectRow[]>`
      select id, source_id, name, description, url, technologies, role, evidence, confidence, status,
             duplicate_of, reviewed_at, created_at
      from public.portfolio_projects where workspace_id = ${workspaceId} and status <> 'rejected'
      order by created_at`;
    return sources.map((s) => ({
      id: s.id,
      url: s.url,
      host: s.host,
      status: s.status,
      lastError: s.last_error,
      finalUrl: s.final_url,
      hasContent: s.has_content,
      fetchedAt: iso(s.fetched_at),
      extractedAt: iso(s.extracted_at),
      reuseAuthorized: s.reuse_authorized,
      reuseAuthorizedAt: iso(s.reuse_authorized_at),
      createdAt: iso(s.created_at)!,
      canDelete: canDeleteOwned(m.role, s.created_by, actor.userId),
      projects: projects
        .filter((p) => p.source_id === s.id)
        .map((p) => ({
          id: p.id,
          sourceId: p.source_id,
          name: p.name,
          description: p.description,
          url: p.url,
          technologies: p.technologies,
          role: p.role,
          evidence: p.evidence,
          confidence: p.confidence === null ? null : Number(p.confidence),
          status: p.status,
          duplicateOf: p.duplicate_of,
          reviewedAt: iso(p.reviewed_at),
          createdAt: iso(p.created_at)!,
        })),
    }));
  });
}

export async function getPortfolioSourceRow(
  sql: Sql,
  actor: UserActor,
  workspaceId: string,
  sourceId: string,
): Promise<SourceRow & { fetched_text: string | null }> {
  const row = await call(sql, actor, async (tx) => {
    const [r] = await tx<(SourceRow & { fetched_text: string | null })[]>`
      select id, url, host, status, last_error, final_url, fetched_text is not null as has_content,
             fetched_text, fetched_at, extracted_at, reuse_authorized, reuse_authorized_at,
             created_by, created_at, fetch_started_at
      from public.portfolio_sources where id = ${sourceId} and workspace_id = ${workspaceId}`;
    return r;
  });
  if (!row) throw identityError('portfolio_source_not_found');
  return row;
}

async function projectInWorkspace(
  sql: Sql,
  actor: UserActor,
  workspaceId: string,
  projectId: string,
) {
  const found = await call(sql, actor, async (tx) => {
    const [r] = await tx<{ id: string }[]>`
      select id from public.portfolio_projects where id = ${projectId} and workspace_id = ${workspaceId}`;
    return r;
  });
  if (!found) throw identityError('portfolio_project_not_found');
}

export async function reviewPortfolioProject(
  sql: Sql,
  actor: UserActor,
  workspaceId: string,
  projectId: string,
  decision: 'confirm' | 'reject',
  edits?: Record<string, unknown>,
) {
  await requireMembership(sql, actor, workspaceId);
  await projectInWorkspace(sql, actor, workspaceId, projectId);
  await call(
    sql,
    actor,
    (tx) =>
      tx`select private.review_portfolio_project(${projectId}, ${decision}, ${edits ? tx.json(edits as never) : null})`,
  );
}

export async function setPortfolioReuse(
  sql: Sql,
  actor: UserActor,
  workspaceId: string,
  sourceId: string,
  authorized: boolean,
) {
  await requireMembership(sql, actor, workspaceId, ['owner', 'admin']);
  await getPortfolioSourceRow(sql, actor, workspaceId, sourceId);
  await call(
    sql,
    actor,
    (tx) => tx`select private.set_portfolio_reuse(${sourceId}, ${authorized})`,
  );
}

export async function deletePortfolioSource(
  sql: Sql,
  actor: UserActor,
  workspaceId: string,
  sourceId: string,
) {
  await requireMembership(sql, actor, workspaceId);
  await getPortfolioSourceRow(sql, actor, workspaceId, sourceId);
  await call(sql, actor, (tx) => tx`select private.delete_portfolio_source(${sourceId})`);
}

/**
 * Portfolio information that may be reused in campaigns (spec §7). M5 campaigns
 * call this; sources without authorisation are excluded, and the caller must ask
 * the user before using them.
 */
export async function listReusablePortfolioProjects(
  sql: Sql,
  actor: UserActor,
  workspaceId: string,
) {
  const sources = await listPortfolio(sql, actor, workspaceId);
  return sources
    .filter((s) => s.reuseAuthorized)
    .flatMap((s) => s.projects.filter((p) => p.status === 'confirmed'));
}
