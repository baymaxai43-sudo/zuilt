import { createHash } from 'node:crypto';
import { unzipSync } from 'fflate';

/**
 * CV file rules. The client's declared type is only a claim: after the upload the
 * server downloads the stored object and checks its real size and magic bytes (and,
 * for DOCX, the OOXML package structure) before the version is accepted.
 */

export const CV_BUCKET = 'cv-files';
export const MAX_CV_BYTES = 10 * 1024 * 1024; // 10 MiB, also the bucket's file_size_limit
export const UPLOAD_URL_TTL_SECONDS = 60 * 30; // pending version expires with its signed URL

export const PDF_MIME = 'application/pdf';
export const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
export const CV_MIME_TYPES = [PDF_MIME, DOCX_MIME] as const;
export type CvMimeType = (typeof CV_MIME_TYPES)[number];

export const EXTENSION_FOR: Record<CvMimeType, string> = { [PDF_MIME]: 'pdf', [DOCX_MIME]: 'docx' };

/** Expected MIME type from a file name, or null when the extension is not supported. */
export function mimeFromFilename(name: string): CvMimeType | null {
  const ext = name.toLowerCase().split('.').pop();
  if (ext === 'pdf') return PDF_MIME;
  if (ext === 'docx') return DOCX_MIME;
  return null;
}

/** Limits that keep a hostile DOCX (zip bomb, huge entry count) from exhausting memory. */
export const DOCX_LIMITS = { maxEntries: 2000, maxDocumentXmlBytes: 20 * 1024 * 1024 };

export type FileCheck = { ok: true } | { ok: false; reason: FileRejectReason };
export type FileRejectReason =
  'file_empty' | 'file_too_large' | 'file_type_mismatch' | 'file_corrupt';

function startsWith(bytes: Uint8Array, signature: number[], offset = 0): boolean {
  if (bytes.length < offset + signature.length) return false;
  return signature.every((b, i) => bytes[offset + i] === b);
}

/** Magic-byte detection. PDF: `%PDF-` (within the first 1 KiB, as readers allow). DOCX: ZIP. */
export function sniffType(bytes: Uint8Array): 'pdf' | 'zip' | null {
  const head = bytes.subarray(0, 1024);
  const pdf = [0x25, 0x50, 0x44, 0x46, 0x2d];
  for (let i = 0; i + pdf.length <= head.length; i++) if (startsWith(head, pdf, i)) return 'pdf';
  if (startsWith(bytes, [0x50, 0x4b, 0x03, 0x04])) return 'zip';
  return null;
}

/** Check a DOCX package's structure without inflating anything but tiny metadata. */
export function inspectDocx(bytes: Uint8Array): FileCheck {
  let entries = 0;
  let hasDocument = false;
  let hasContentTypes = false;
  let tooBig = false;
  try {
    unzipSync(bytes, {
      filter(file) {
        entries++;
        if (file.name === 'word/document.xml') {
          hasDocument = true;
          if (file.originalSize > DOCX_LIMITS.maxDocumentXmlBytes) tooBig = true;
        }
        if (file.name === '[Content_Types].xml') hasContentTypes = true;
        return false; // inspect the central directory only
      },
    });
  } catch {
    return { ok: false, reason: 'file_corrupt' };
  }
  if (entries > DOCX_LIMITS.maxEntries || tooBig) return { ok: false, reason: 'file_corrupt' };
  if (!hasDocument || !hasContentTypes) return { ok: false, reason: 'file_type_mismatch' };
  return { ok: true };
}

/** Full server-side verification of an uploaded CV against its declared type. */
export function verifyCvFile(bytes: Uint8Array, declared: CvMimeType): FileCheck {
  if (bytes.length === 0) return { ok: false, reason: 'file_empty' };
  if (bytes.length > MAX_CV_BYTES) return { ok: false, reason: 'file_too_large' };
  const sniffed = sniffType(bytes);
  if (declared === PDF_MIME) {
    return sniffed === 'pdf' ? { ok: true } : { ok: false, reason: 'file_type_mismatch' };
  }
  if (sniffed !== 'zip') return { ok: false, reason: 'file_type_mismatch' };
  return inspectDocx(bytes);
}

export function sha256(bytes: Uint8Array): Buffer {
  return createHash('sha256').update(bytes).digest();
}
