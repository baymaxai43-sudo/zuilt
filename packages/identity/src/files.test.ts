import { strToU8, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import {
  DOCX_MIME,
  MAX_CV_BYTES,
  mimeFromFilename,
  PDF_MIME,
  sniffType,
  verifyCvFile,
} from './files';
import { buildTestDocx, buildTestPdf } from './testing';
import {
  docxXmlToText,
  extractCvText,
  normaliseExtractedText,
  TextExtractionError,
} from './text-extraction';

const CV_LINES = [
  'Ada Lovelace',
  'Senior Backend Engineer',
  'Experience: Analytical Engines Ltd, Lead Engineer, 2019 - Present',
  'Skills: TypeScript, PostgreSQL, Distributed systems',
];

describe('CV file verification (magic bytes, size, structure)', () => {
  it('maps extensions to the two supported types only', () => {
    expect(mimeFromFilename('cv.PDF')).toBe(PDF_MIME);
    expect(mimeFromFilename('cv.docx')).toBe(DOCX_MIME);
    expect(mimeFromFilename('cv.doc')).toBeNull();
    expect(mimeFromFilename('cv.pdf.exe')).toBeNull();
  });

  it('accepts a real PDF and DOCX for their declared types', () => {
    expect(verifyCvFile(buildTestPdf(CV_LINES), PDF_MIME)).toEqual({ ok: true });
    expect(verifyCvFile(buildTestDocx(CV_LINES), DOCX_MIME)).toEqual({ ok: true });
  });

  it('rejects type mismatches, empty and oversized files', () => {
    const pdf = buildTestPdf(CV_LINES);
    const docx = buildTestDocx(CV_LINES);
    expect(verifyCvFile(pdf, DOCX_MIME)).toEqual({ ok: false, reason: 'file_type_mismatch' });
    expect(verifyCvFile(docx, PDF_MIME)).toEqual({ ok: false, reason: 'file_type_mismatch' });
    const html = strToU8('<html><script>alert(1)</script></html>');
    expect(verifyCvFile(html, PDF_MIME)).toEqual({ ok: false, reason: 'file_type_mismatch' });
    expect(verifyCvFile(new Uint8Array(0), PDF_MIME)).toEqual({ ok: false, reason: 'file_empty' });
    const big = new Uint8Array(MAX_CV_BYTES + 1);
    big.set(pdf.subarray(0, 8));
    expect(verifyCvFile(big, PDF_MIME)).toEqual({ ok: false, reason: 'file_too_large' });
  });

  it('rejects a ZIP that is not a Word document, and a corrupt ZIP', () => {
    const notDocx = zipSync({ 'hello.txt': strToU8('hi') });
    expect(sniffType(notDocx)).toBe('zip');
    expect(verifyCvFile(notDocx, DOCX_MIME)).toEqual({ ok: false, reason: 'file_type_mismatch' });
    const corrupt = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1, 2, 3, 4, 5, 6]);
    expect(verifyCvFile(corrupt, DOCX_MIME)).toEqual({ ok: false, reason: 'file_corrupt' });
  });
});

describe('deterministic text extraction', () => {
  it('extracts text from a PDF', async () => {
    const text = await extractCvText(buildTestPdf(CV_LINES), PDF_MIME);
    expect(text).toContain('Ada Lovelace');
    expect(text).toContain('Analytical Engines Ltd');
    expect(text).toContain('PostgreSQL');
  });

  it('extracts paragraphs, tabs and entities from a DOCX', async () => {
    const text = await extractCvText(buildTestDocx([...CV_LINES, 'R&D <lead>']), DOCX_MIME);
    expect(text.split('\n')[0]).toBe('Ada Lovelace');
    expect(text).toContain('R&D <lead>');
    expect(docxXmlToText('<w:p><w:r><w:t>a</w:t><w:tab/><w:t>b&#x41;</w:t></w:r></w:p>')).toBe(
      'a\tbA\n',
    );
  });

  it('is deterministic', async () => {
    const pdf = buildTestPdf(CV_LINES);
    expect(await extractCvText(pdf, PDF_MIME)).toBe(await extractCvText(pdf, PDF_MIME));
  });

  it('reports text_empty for a document without text and text_unreadable for garbage', async () => {
    await expect(extractCvText(buildTestDocx(['  ']), DOCX_MIME)).rejects.toMatchObject({
      reason: 'text_empty',
    });
    const garbage = strToU8('%PDF-1.4 this is not really a pdf');
    const error = await extractCvText(garbage, PDF_MIME).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(TextExtractionError);
    expect((error as TextExtractionError).reason).toBe('text_unreadable');
  });

  it('normalises whitespace and strips control characters', () => {
    expect(normaliseExtractedText('a\u0000b  \t c\r\n\n\n\nd')).toBe('a b c\n\nd');
  });
});
