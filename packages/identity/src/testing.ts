/**
 * TEST-ONLY helpers. Import from `@zuilt/identity/testing`; never from application
 * code. Nothing here is wired into a production code path: the stub AI provider in
 * particular exists only so extraction can be tested without a GEMINI_API_KEY, and it
 * says so in its name and model id.
 */
import { strToU8, zipSync } from 'fflate';
import type { AiProvider, GenerateRequest, GenerateResult } from '@zuilt/ai';
import type { CvStorage, SignedUpload } from './storage';
import { StorageError } from './storage';
import type { FetchedPage, PortfolioPageAdapter } from './portfolio/fetcher';

/** TEST-ONLY stand-in for Gemini: returns scripted structured output. */
export class TestOnlyStubAiProvider implements AiProvider {
  readonly name = 'gemini' as const;
  readonly model = 'test-only-stub';
  readonly requests: GenerateRequest[] = [];

  constructor(
    private readonly reply: (request: GenerateRequest) => unknown | Promise<unknown>,
    private readonly configured = true,
  ) {}

  isConfigured() {
    return this.configured;
  }

  async generate(request: GenerateRequest): Promise<GenerateResult> {
    this.requests.push(request);
    const data = await this.reply(request);
    return { text: JSON.stringify(data), data, provider: this.name, model: this.model };
  }
}

/** TEST-ONLY in-memory storage that mimics the bucket's private, path-scoped behaviour. */
export class TestOnlyMemoryStorage implements CvStorage {
  readonly bucket = 'cv-files';
  readonly objects = new Map<string, Uint8Array>();
  readonly signed = new Set<string>();
  failRemove = false;
  failSign = false;

  async createSignedUploadUrl(path: string): Promise<SignedUpload> {
    if (this.failSign) throw new StorageError('storage_unavailable');
    this.signed.add(path);
    return {
      signedUrl: `https://storage.test/upload/${path}?token=t`,
      path,
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    };
  }

  /** What the browser's PUT to the signed URL does. */
  put(path: string, bytes: Uint8Array) {
    if (!this.signed.has(path)) throw new Error(`no signed upload for ${path}`);
    this.objects.set(path, bytes);
  }

  async download(path: string, maxBytes: number) {
    const bytes = this.objects.get(path);
    if (!bytes) return null;
    if (bytes.length > maxBytes) throw new StorageError('file_too_large');
    return bytes;
  }

  async createSignedDownloadUrl(path: string, expires: number, name: string) {
    return `https://storage.test/download/${path}?expires=${expires}&download=${encodeURIComponent(name)}`;
  }

  async remove(paths: string[]) {
    if (this.failRemove) throw new StorageError('storage_unavailable');
    for (const p of paths) this.objects.delete(p);
  }
}

/** TEST-ONLY portfolio adapter returning a scripted page. */
export class TestOnlyPortfolioAdapter implements PortfolioPageAdapter {
  readonly name = 'test-only';
  readonly calls: string[] = [];
  constructor(private readonly page: (url: string) => FetchedPage | Promise<FetchedPage>) {}
  isConfigured() {
    return true;
  }
  async fetchPage(url: string) {
    this.calls.push(url);
    return this.page(url);
  }
}

/** Build a small, valid single-page PDF with the given text lines (Helvetica). */
export function buildTestPdf(lines: string[]): Uint8Array {
  const esc = (s: string) => s.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
  const stream = [
    'BT',
    '/F1 11 Tf',
    '14 TL',
    '50 780 Td',
    ...lines.map((l, i) => `${i === 0 ? '' : 'T* '}(${esc(l)}) Tj`),
    'ET',
  ].join('\n');
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 842] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${Buffer.byteLength(stream, 'latin1')} >>\nstream\n${stream}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
  ];
  let out = '%PDF-1.4\n';
  const offsets: number[] = [];
  objects.forEach((body, i) => {
    offsets.push(Buffer.byteLength(out, 'latin1'));
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = Buffer.byteLength(out, 'latin1');
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const o of offsets) out += `${String(o).padStart(10, '0')} 00000 n \n`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new Uint8Array(Buffer.from(out, 'latin1'));
}

/** Build a minimal valid DOCX with one paragraph per line. */
export function buildTestDocx(
  lines: string[],
  extraEntries: Record<string, string> = {},
): Uint8Array {
  const xmlEscape = (s: string) =>
    s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const body = lines
    .map((l) => `<w:p><w:r><w:t xml:space="preserve">${xmlEscape(l)}</w:t></w:r></w:p>`)
    .join('');
  return zipSync({
    '[Content_Types].xml': strToU8(
      '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
    ),
    'word/document.xml': strToU8(
      `<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}</w:body></w:document>`,
    ),
    ...Object.fromEntries(Object.entries(extraEntries).map(([k, v]) => [k, strToU8(v)])),
  });
}
