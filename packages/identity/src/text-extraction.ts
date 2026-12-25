import { unzipSync, strFromU8 } from 'fflate';
import { DOCX_LIMITS, DOCX_MIME, PDF_MIME, type CvMimeType } from './files';

/**
 * Deterministic text extraction from CV files (no AI). PDF via pdf.js (unpdf's
 * serverless build), DOCX by reading word/document.xml from the OOXML package.
 * The result is the only document text the AI structuring step ever sees.
 */

export const MAX_PDF_PAGES = 50;
export const MAX_EXTRACTED_CHARS = 200_000;
/** Below this many letters/digits the file is treated as having no text (e.g. a scan). */
export const MIN_TEXT_CHARS = 30;

export type TextExtractionReason =
  'text_unreadable' | 'text_empty' | 'too_many_pages' | 'unsupported_type';

export class TextExtractionError extends Error {
  constructor(readonly reason: TextExtractionReason) {
    super(reason);
    this.name = 'TextExtractionError';
  }
}

/** Collapse whitespace while keeping line structure; strip control characters. */
export function normaliseExtractedText(raw: string): string {
  return (
    raw
      .normalize('NFC')
      .replace(/\r\n?/g, '\n')
      // eslint-disable-next-line no-control-regex -- stripping control characters is the point
      .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\uFFFD]/g, ' ')
      .replace(/[ \t\u00A0]+/g, ' ')
      .replace(/ *\n */g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim()
      .slice(0, MAX_EXTRACTED_CHARS)
  );
}

const XML_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
};

function decodeXml(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, entity: string) => {
    if (entity[0] === '#') {
      const code =
        entity[1] === 'x' || entity[1] === 'X'
          ? Number.parseInt(entity.slice(2), 16)
          : Number.parseInt(entity.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : '';
    }
    return XML_ENTITIES[entity] ?? match;
  });
}

/** Text of a WordprocessingML body: runs (`w:t`), tabs, breaks and paragraph ends. */
export function docxXmlToText(xml: string): string {
  const out: string[] = [];
  const token =
    /<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>|<w:tab\b[^>]*\/>|<w:(?:br|cr)\b[^>]*\/>|<\/w:p>/g;
  for (const m of xml.matchAll(token)) {
    if (m[1] !== undefined) out.push(decodeXml(m[1]));
    else if (m[0].startsWith('<w:tab')) out.push('\t');
    else out.push('\n');
  }
  return out.join('');
}

export function extractDocxText(bytes: Uint8Array): string {
  let files: Record<string, Uint8Array>;
  let entries = 0;
  try {
    files = unzipSync(bytes, {
      filter(file) {
        entries++;
        if (entries > DOCX_LIMITS.maxEntries) throw new TextExtractionError('text_unreadable');
        return (
          file.name === 'word/document.xml' && file.originalSize <= DOCX_LIMITS.maxDocumentXmlBytes
        );
      },
    });
  } catch {
    throw new TextExtractionError('text_unreadable');
  }
  const doc = files['word/document.xml'];
  if (!doc || doc.length > DOCX_LIMITS.maxDocumentXmlBytes) {
    throw new TextExtractionError('text_unreadable');
  }
  return docxXmlToText(strFromU8(doc));
}

export async function extractPdfText(bytes: Uint8Array): Promise<string> {
  // Lazy import: pdf.js is large and only needed here.
  const { getDocumentProxy, extractText } = await import('unpdf');
  let pdf;
  try {
    // Copy: pdf.js may transfer/detach the buffer it is given.
    pdf = await getDocumentProxy(new Uint8Array(bytes), {
      useSystemFonts: false,
      verbosity: 0,
      disableFontFace: true,
    });
  } catch {
    throw new TextExtractionError('text_unreadable');
  }
  try {
    if (pdf.numPages > MAX_PDF_PAGES) throw new TextExtractionError('too_many_pages');
    const { text } = await extractText(pdf, { mergePages: false });
    return text.join('\n\n');
  } catch (error) {
    if (error instanceof TextExtractionError) throw error;
    throw new TextExtractionError('text_unreadable');
  } finally {
    await pdf.loadingTask.destroy().catch(() => undefined);
  }
}

/** Extract and normalise CV text, or throw TextExtractionError with a stable reason. */
export async function extractCvText(bytes: Uint8Array, mime: CvMimeType): Promise<string> {
  let raw: string;
  if (mime === PDF_MIME) raw = await extractPdfText(bytes);
  else if (mime === DOCX_MIME) raw = extractDocxText(bytes);
  else throw new TextExtractionError('unsupported_type');
  const text = normaliseExtractedText(raw);
  if (text.replace(/[^\p{L}\p{N}]/gu, '').length < MIN_TEXT_CHARS) {
    throw new TextExtractionError('text_empty');
  }
  return text;
}
