'use client';

import { useRouter } from 'next/navigation';
import { useRef, useState, type FormEvent } from 'react';
import type { CvVersionView, CvView } from '@zuilt/identity';
import { api, fieldError, type ApiFailure } from '@/lib/client/api';
import { Alert, Button, EmptyState, Field } from './ui';

/**
 * CV Library client UI. The server decides everything (signed URLs, verification,
 * extraction, permissions); this component only drives the steps and shows status.
 */

export interface Capabilities {
  cvStorage: boolean;
  cvExtraction: boolean;
  portfolioFetch: boolean;
}

const PDF = 'application/pdf';
const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const MAX_BYTES = 10 * 1024 * 1024;

function mimeFor(file: File): string | null {
  const name = file.name.toLowerCase();
  if (name.endsWith('.pdf')) return PDF;
  if (name.endsWith('.docx')) return DOCX;
  return null;
}

const sizeLabel = (n: number | null) =>
  n === null
    ? ''
    : n < 1024 * 1024
      ? `${Math.max(1, Math.round(n / 1024))} KB`
      : `${(n / 1024 / 1024).toFixed(1)} MB`;
const date = (iso: string | null) =>
  iso ? new Intl.DateTimeFormat('en', { dateStyle: 'medium' }).format(new Date(iso)) : '';

const REASONS: Record<string, string> = {
  file_type_mismatch: 'the file is not the PDF/DOCX it claims to be',
  file_corrupt: 'the file is damaged',
  file_empty: 'the file is empty',
  file_too_large: 'the file is larger than 10 MB',
  upload_expired: 'the upload link expired',
  storage_unavailable: 'storage was unavailable',
  text_empty: 'no text found (is it a scanned image?)',
  text_unreadable: 'the document could not be read',
  too_many_pages: 'it has more than 50 pages',
  model_output_invalid: 'the AI answer was unusable',
  storage_error: 'the result could not be saved',
};
const reasonText = (r: string | null) => (r ? (REASONS[r] ?? r.replace(/_/g, ' ')) : '');

export function extractionStatusText(
  v: CvVersionView,
  caps: Capabilities,
): { text: string; tone: string } {
  if (v.uploadStatus === 'pending_upload')
    return { text: 'Upload not finished', tone: 'bg-amber-50 text-amber-800' };
  if (v.uploadStatus === 'rejected')
    return { text: `Rejected: ${reasonText(v.uploadError)}`, tone: 'bg-red-50 text-red-700' };
  switch (v.extractionStatus) {
    case 'not_started':
      return { text: 'Uploaded', tone: 'bg-slate-100 text-slate-700' };
    case 'text_extracted':
      return caps.cvExtraction
        ? { text: 'Text read · ready to extract', tone: 'bg-slate-100 text-slate-700' }
        : { text: 'Text read · AI extraction not configured', tone: 'bg-slate-100 text-slate-700' };
    case 'text_failed':
      return {
        text: `Text not readable: ${reasonText(v.extractionError)}`,
        tone: 'bg-amber-50 text-amber-800',
      };
    case 'processing':
      return { text: 'Extracting…', tone: 'bg-brand-50 text-brand-700' };
    case 'succeeded':
      return {
        text: `${v.extractedFactCount ?? 0} new suggestion${v.extractedFactCount === 1 ? '' : 's'} extracted`,
        tone: 'bg-emerald-50 text-emerald-800',
      };
    case 'failed':
      return {
        text: `Extraction failed: ${reasonText(v.extractionError)}. Existing information unchanged.`,
        tone: 'bg-red-50 text-red-700',
      };
  }
}

/** Upload a new CV, or a new version of `cvId`. Returns after verification and (if configured) extraction. */
async function uploadFlow(
  workspaceId: string,
  file: File,
  target: { title: string } | { cvId: string },
  extract: boolean,
  onStep: (s: string) => void,
): Promise<{ ok: true; cvId: string } | { ok: false; message: string; failure?: ApiFailure }> {
  const mimeType = mimeFor(file);
  if (!mimeType) return { ok: false, message: 'Choose a .pdf or .docx file.' };
  if (file.size > MAX_BYTES) return { ok: false, message: 'The file is larger than 10 MB.' };
  onStep('Preparing upload…');
  const started = await api<{
    cvId: string;
    versionId: string;
    upload: { signedUrl: string; method: 'PUT'; headers: Record<string, string> };
  }>(`/api/workspaces/${workspaceId}/cvs/uploads`, {
    body: { fileName: file.name, mimeType, sizeBytes: file.size, ...target },
  });
  if (!started.ok) return { ok: false, message: started.error.message, failure: started };
  onStep('Uploading…');
  try {
    const put = await fetch(started.data.upload.signedUrl, {
      method: started.data.upload.method,
      headers: started.data.upload.headers,
      body: file,
    });
    if (!put.ok)
      return { ok: false, message: 'The file could not be uploaded to storage. Try again.' };
  } catch {
    return { ok: false, message: 'The file could not be uploaded. Check your connection.' };
  }
  const { cvId, versionId } = started.data;
  onStep('Checking the file and reading its text…');
  const done = await api(
    `/api/workspaces/${workspaceId}/cvs/${cvId}/versions/${versionId}/complete`,
    { body: {} },
  );
  if (!done.ok) return { ok: false, message: done.error.message };
  if (extract) {
    onStep('Extracting your information…');
    const ex = await api(
      `/api/workspaces/${workspaceId}/cvs/${cvId}/versions/${versionId}/extract`,
      { body: {} },
    );
    if (!ex.ok) return { ok: false, message: `Uploaded. ${ex.error.message}` };
  }
  return { ok: true, cvId };
}

export function CvUploadForm({
  workspaceId,
  capabilities,
  onDone,
  compact = false,
}: {
  workspaceId: string;
  capabilities: Capabilities;
  onDone?: () => void | Promise<void>;
  compact?: boolean;
}) {
  const router = useRouter();
  const [step, setStep] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [failure, setFailure] = useState<ApiFailure | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const formRef = useRef<HTMLFormElement>(null);

  if (!capabilities.cvStorage) {
    return (
      <Alert tone="info">
        CV upload is not available on this deployment: file storage (Supabase) is not configured.
      </Alert>
    );
  }

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const file = form.get('file');
    const title = String(form.get('title') ?? '').trim();
    setError(null);
    setFailure(null);
    setNotice(null);
    if (!(file instanceof File) || file.size === 0) {
      setError('Choose a file to upload.');
      return;
    }
    const result = await uploadFlow(
      workspaceId,
      file,
      { title: title || file.name.replace(/\.(pdf|docx)$/i, '').slice(0, 120) },
      capabilities.cvExtraction,
      setStep,
    );
    setStep(null);
    if (!result.ok) {
      setError(result.message);
      setFailure(result.failure ?? null);
      router.refresh();
      return;
    }
    formRef.current?.reset();
    setNotice(
      capabilities.cvExtraction
        ? 'CV uploaded and extracted. Review the suggestions in your professional profile.'
        : 'CV uploaded. AI extraction is not configured on this deployment, so nothing was extracted.',
    );
    await onDone?.();
    router.refresh();
  }

  return (
    <form ref={formRef} onSubmit={onSubmit} className="flex flex-col gap-4" noValidate>
      {error ? <Alert>{error}</Alert> : null}
      {notice ? <Alert tone="success">{notice}</Alert> : null}
      <div className={compact ? 'flex flex-col gap-4' : 'grid gap-4 sm:grid-cols-2'}>
        <Field
          id="cv-title"
          name="title"
          label="Title"
          placeholder="e.g. Backend engineering CV"
          maxLength={120}
          error={fieldError(failure, 'title')}
          hint="Defaults to the file name."
        />
        <div className="flex flex-col gap-1.5">
          <label htmlFor="cv-file" className="text-sm font-medium text-ink">
            File (PDF or DOCX, up to 10 MB)
          </label>
          <input
            id="cv-file"
            name="file"
            type="file"
            accept=".pdf,.docx,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document"
            className="rounded-lg border border-line-strong px-3 py-2 text-sm file:mr-3 file:rounded-md file:border-0 file:bg-slate-100 file:px-3 file:py-1.5 file:text-sm file:font-medium"
          />
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <Button type="submit" disabled={step !== null}>
          {step ?? 'Upload CV'}
        </Button>
        {!capabilities.cvExtraction ? (
          <span className="text-xs text-muted">
            AI extraction is not configured; the file is stored and its text read.
          </span>
        ) : null}
      </div>
    </form>
  );
}

function CvCard({
  cv,
  workspaceId,
  capabilities,
}: {
  cv: CvView;
  workspaceId: string;
  capabilities: Capabilities;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [failure, setFailure] = useState<ApiFailure | null>(null);
  const versionInput = useRef<HTMLInputElement>(null);
  const current = cv.currentVersion;
  const base = `/api/workspaces/${workspaceId}/cvs/${cv.id}`;

  async function run(label: string, fn: () => Promise<string | null>) {
    setBusy(label);
    setError(null);
    const message = await fn();
    setBusy(null);
    if (message) setError(message);
    router.refresh();
  }

  async function onSave(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const roles = String(form.get('roles') ?? '')
      .split(',')
      .map((r) => r.trim())
      .filter(Boolean);
    const res = await api(base, {
      method: 'PATCH',
      body: { title: form.get('title'), description: form.get('description'), targetRoles: roles },
    });
    if (!res.ok) {
      setFailure(res);
      return;
    }
    setFailure(null);
    setEditing(false);
    router.refresh();
  }

  const status = current ? extractionStatusText(current, capabilities) : null;
  const canExtract =
    current?.uploadStatus === 'uploaded' &&
    ['text_extracted', 'succeeded', 'failed', 'text_failed', 'not_started'].includes(
      current.extractionStatus,
    );

  return (
    <li className="rounded-card border border-line bg-white p-5 shadow-card sm:p-6">
      {editing ? (
        <form onSubmit={onSave} className="flex flex-col gap-3" noValidate>
          {failure && failure.error.code !== 'VALIDATION_ERROR' ? (
            <Alert>{failure.error.message}</Alert>
          ) : null}
          <Field
            id={`t-${cv.id}`}
            name="title"
            label="Title"
            defaultValue={cv.title}
            maxLength={120}
            error={fieldError(failure, 'title')}
          />
          <div className="flex flex-col gap-1.5">
            <label htmlFor={`d-${cv.id}`} className="text-sm font-medium">
              Description
            </label>
            <textarea
              id={`d-${cv.id}`}
              name="description"
              defaultValue={cv.description ?? ''}
              maxLength={2000}
              rows={3}
              className="rounded-lg border border-line-strong px-3 py-2 text-sm"
            />
          </div>
          <Field
            id={`r-${cv.id}`}
            name="roles"
            label="Professional roles (comma separated)"
            defaultValue={cv.targetRoles.join(', ')}
            hint="Which roles this CV is for, e.g. Backend engineer, SRE."
            error={fieldError(failure, 'targetRoles')}
          />
          <div className="flex gap-2">
            <Button type="submit">Save</Button>
            <Button type="button" variant="secondary" onClick={() => setEditing(false)}>
              Cancel
            </Button>
          </div>
        </form>
      ) : (
        <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
          <div className="min-w-0">
            <h3 className="truncate text-base font-semibold">{cv.title}</h3>
            {cv.description ? <p className="mt-1 text-sm text-muted">{cv.description}</p> : null}
            {cv.targetRoles.length ? (
              <div className="mt-2 flex flex-wrap gap-1.5">
                {cv.targetRoles.map((r) => (
                  <span
                    key={r}
                    className="rounded-full bg-brand-50 px-2.5 py-0.5 text-xs font-medium text-brand-700"
                  >
                    {r}
                  </span>
                ))}
              </div>
            ) : null}
            {current ? (
              <p className="mt-2 truncate text-xs text-muted">
                v{current.versionNumber} · {current.originalFilename} ·{' '}
                {sizeLabel(current.sizeBytes)} · {date(current.uploadedAt ?? current.createdAt)}
              </p>
            ) : (
              <p className="mt-2 text-xs text-muted">No verified version yet.</p>
            )}
            {status ? (
              <span
                className={`mt-2 inline-flex rounded-full px-2.5 py-1 text-xs font-medium ${status.tone}`}
              >
                {status.text}
              </span>
            ) : null}
          </div>
          <div className="flex flex-wrap gap-2 sm:justify-end">
            {current?.uploadStatus === 'uploaded' ? (
              <Button
                variant="secondary"
                disabled={busy !== null}
                onClick={() =>
                  run('download', async () => {
                    const res = await api<{ url: string }>(
                      `${base}/versions/${current.id}/download`,
                    );
                    if (!res.ok) return res.error.message;
                    window.location.assign(res.data.url);
                    return null;
                  })
                }
              >
                Download
              </Button>
            ) : null}
            {canExtract && capabilities.cvExtraction ? (
              <Button
                variant="secondary"
                disabled={busy !== null}
                onClick={() =>
                  run('extract', async () => {
                    const res = await api(`${base}/versions/${current!.id}/extract`, { body: {} });
                    return res.ok ? null : res.error.message;
                  })
                }
              >
                {busy === 'extract'
                  ? 'Extracting…'
                  : current?.extractionStatus === 'succeeded'
                    ? 'Re-extract'
                    : 'Extract'}
              </Button>
            ) : null}
            {capabilities.cvStorage ? (
              <>
                <Button
                  variant="secondary"
                  disabled={busy !== null}
                  onClick={() => versionInput.current?.click()}
                >
                  {busy === 'version' ? 'Uploading…' : 'New version'}
                </Button>
                <input
                  ref={versionInput}
                  type="file"
                  hidden
                  accept=".pdf,.docx"
                  aria-label={`Upload a new version of ${cv.title}`}
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    e.target.value = '';
                    if (!file) return;
                    void run('version', async () => {
                      const r = await uploadFlow(
                        workspaceId,
                        file,
                        { cvId: cv.id },
                        capabilities.cvExtraction,
                        () => undefined,
                      );
                      return r.ok ? null : r.message;
                    });
                  }}
                />
              </>
            ) : null}
            <Button variant="ghost" onClick={() => setEditing(true)}>
              Edit
            </Button>
            {cv.canDelete ? (
              <Button
                variant="ghost"
                className="text-red-600 hover:text-red-700"
                disabled={busy !== null}
                onClick={() => {
                  if (
                    !window.confirm(
                      `Delete “${cv.title}” and all ${cv.versions.length} version(s)? Facts you already accepted stay in your profile.`,
                    )
                  )
                    return;
                  void run('delete', async () => {
                    const res = await api(base, { method: 'DELETE' });
                    return res.ok ? null : res.error.message;
                  });
                }}
              >
                Delete
              </Button>
            ) : null}
          </div>
        </div>
      )}
      {error ? (
        <div className="mt-3">
          <Alert>{error}</Alert>
        </div>
      ) : null}
      {cv.versions.length > 1 ? (
        <details className="mt-4 border-t border-slate-100 pt-3">
          <summary className="cursor-pointer text-sm font-medium text-muted">
            Version history ({cv.versions.length})
          </summary>
          <ul className="mt-2 divide-y divide-line">
            {cv.versions.map((v) => {
              const s = extractionStatusText(v, capabilities);
              return (
                <li
                  key={v.id}
                  className="flex flex-col gap-1 py-2 text-xs sm:flex-row sm:items-center sm:justify-between"
                >
                  <span className="truncate">
                    v{v.versionNumber}
                    {v.isCurrent ? ' (current)' : ''} · {v.originalFilename} ·{' '}
                    {date(v.uploadedAt ?? v.createdAt)}
                  </span>
                  <span className={`self-start rounded-full px-2 py-0.5 ${s.tone}`}>{s.text}</span>
                </li>
              );
            })}
          </ul>
        </details>
      ) : null}
    </li>
  );
}

export function CvList({
  cvs,
  workspaceId,
  capabilities,
}: {
  cvs: CvView[];
  workspaceId: string;
  capabilities: Capabilities;
}) {
  if (cvs.length === 0) {
    return (
      <EmptyState
        icon="cv"
        title="No CVs yet"
        description="Upload your first one above. ZUILT reads it into your professional profile for you to review."
      />
    );
  }
  return (
    <ul className="flex flex-col gap-4">
      {cvs.map((cv) => (
        <CvCard key={cv.id} cv={cv} workspaceId={workspaceId} capabilities={capabilities} />
      ))}
    </ul>
  );
}
