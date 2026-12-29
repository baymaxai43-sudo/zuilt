import type { CvView } from '@zuilt/identity';
import { api, type ApiFailure } from './api';

/**
 * Attach a CV in the chat: upload it privately (signed URL to storage), let the server
 * verify it and read its text, then "use" it — the server reads the details and puts
 * them in the member's profile straight away (no review step). Pure steps over the API;
 * the server decides everything.
 */

export const CV_ACCEPT =
  '.pdf,.docx,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const PDF = 'application/pdf';
const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
export const CV_MAX_BYTES = 10 * 1024 * 1024;

export function cvMimeType(file: { name: string }): string | null {
  const name = file.name.toLowerCase();
  if (name.endsWith('.pdf')) return PDF;
  if (name.endsWith('.docx')) return DOCX;
  return null;
}

/** Why a file cannot be attached, before anything is uploaded (null when it can). */
export function cvFileProblem(file: { name: string; size: number }): string | null {
  if (!cvMimeType(file)) return 'Attach a PDF or Word (.docx) file.';
  if (file.size > CV_MAX_BYTES) return 'That file is larger than 10 MB.';
  if (file.size === 0) return 'That file is empty.';
  return null;
}

/** A CV title from its file name ("Ada_Lovelace-CV.pdf" → "Ada Lovelace CV"). */
export function cvTitle(fileName: string): string {
  const base = fileName
    .replace(/\.(pdf|docx)$/i, '')
    .replace(/[_-]+/g, ' ')
    .trim();
  return (base || 'CV').slice(0, 120);
}

const READ_PROBLEMS: Record<string, string> = {
  text_empty: 'no text was found in it (is it a scanned image?)',
  text_unreadable: 'its text could not be read',
  too_many_pages: 'it has more than 50 pages',
  file_corrupt: 'the file is damaged',
};

export interface UsedCv {
  cv: CvView;
  extraction: 'done' | 'already_done' | 'not_configured' | 'failed';
  reason: string | null;
  accepted: number;
}

export type CvAttachResult =
  { ok: true; used: UsedCv } | { ok: false; message: string; failure?: ApiFailure };

/** The message the chat sends for an attached CV (what the member sees in their bubble). */
export function attachedCvMessage(fileName: string, used: UsedCv | null): string {
  const head = `Attached my CV “${fileName}”.`;
  if (!used || used.extraction === 'done' || used.extraction === 'already_done') return head;
  if (used.extraction === 'not_configured') {
    return `${head} (ZUILT stored it, but reading CVs is not switched on yet.)`;
  }
  const why = (used.reason && READ_PROBLEMS[used.reason]) ?? 'it could not be read';
  return `${head} (ZUILT stored it, but ${why}.)`;
}

export async function attachCv(
  workspaceId: string,
  file: File,
  onStep: (step: string) => void,
  fetcher: typeof fetch = fetch,
): Promise<CvAttachResult> {
  const problem = cvFileProblem(file);
  if (problem) return { ok: false, message: problem };
  const ws = `/api/workspaces/${workspaceId}`;
  onStep('Uploading your CV…');
  const started = await api<{
    cvId: string;
    versionId: string;
    upload: { signedUrl: string; method: 'PUT'; headers: Record<string, string> };
  }>(`${ws}/cvs/uploads`, {
    body: {
      fileName: file.name,
      mimeType: cvMimeType(file),
      sizeBytes: file.size,
      title: cvTitle(file.name),
    },
  });
  if (!started.ok) return { ok: false, message: started.error.message, failure: started };
  try {
    const put = await fetcher(started.data.upload.signedUrl, {
      method: started.data.upload.method,
      headers: started.data.upload.headers,
      body: file,
    });
    if (!put.ok) return { ok: false, message: 'The CV could not be uploaded. Try again.' };
  } catch {
    return { ok: false, message: 'The CV could not be uploaded. Check your connection.' };
  }
  const { cvId, versionId } = started.data;
  onStep('Checking the file…');
  const done = await api(`${ws}/cvs/${cvId}/versions/${versionId}/complete`, { body: {} });
  if (!done.ok) return { ok: false, message: done.error.message, failure: done };
  onStep('Reading your CV…');
  const used = await api<UsedCv>(`${ws}/cvs/${cvId}/versions/${versionId}/use`, { body: {} });
  if (!used.ok) return { ok: false, message: used.error.message, failure: used };
  return { ok: true, used: used.data };
}
