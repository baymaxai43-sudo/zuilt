import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Attaching a CV in the chat: the file checks, the title, the message the chat sends, and
 * the upload → complete → use steps over the API (the server decides everything).
 */

const { api } = vi.hoisted(() => ({ api: vi.fn() }));
vi.mock('./api', () => ({ api }));

const { attachCv, attachedCvMessage, cvFileProblem, cvMimeType, cvTitle, CV_MAX_BYTES } =
  await import('./cv-upload');

const WS = '11111111-1111-4111-8111-111111111111';
const CV = '22222222-2222-4222-8222-222222222222';
const VERSION = '33333333-3333-4333-8333-333333333333';

function pdf(name = 'Ada_Lovelace-CV.pdf', bytes = 'hello') {
  return new File([bytes], name, { type: 'application/pdf' });
}

const used = {
  cv: { id: CV },
  extraction: 'done' as const,
  reason: null,
  accepted: 7,
};

beforeEach(() => {
  api.mockReset();
});

describe('file checks', () => {
  it('takes PDF and Word (.docx) only, by file name', () => {
    expect(cvMimeType({ name: 'cv.PDF' })).toBe('application/pdf');
    expect(cvMimeType({ name: 'cv.docx' })).toBe(
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    );
    expect(cvMimeType({ name: 'cv.doc' })).toBeNull();
    expect(cvMimeType({ name: 'cv.png' })).toBeNull();
  });

  it('says why a file cannot be attached before anything is uploaded', () => {
    expect(cvFileProblem({ name: 'cv.png', size: 10 })).toMatch(/PDF or Word/);
    expect(cvFileProblem({ name: 'cv.pdf', size: CV_MAX_BYTES + 1 })).toMatch(/10 MB/);
    expect(cvFileProblem({ name: 'cv.pdf', size: 0 })).toMatch(/empty/);
    expect(cvFileProblem({ name: 'cv.pdf', size: 10 })).toBeNull();
  });

  it('makes a title from the file name', () => {
    expect(cvTitle('Ada_Lovelace-CV.pdf')).toBe('Ada Lovelace CV');
    expect(cvTitle('.pdf')).toBe('CV');
    expect(cvTitle(`${'x'.repeat(200)}.docx`)).toHaveLength(120);
  });
});

describe('the message the chat sends', () => {
  it('is just the attachment line when the CV was read', () => {
    expect(attachedCvMessage('cv.pdf', used as never)).toBe('Attached my CV “cv.pdf”.');
    expect(attachedCvMessage('cv.pdf', null)).toBe('Attached my CV “cv.pdf”.');
  });

  it('says plainly when the CV was stored but could not be read', () => {
    expect(
      attachedCvMessage('cv.pdf', { ...used, extraction: 'failed', reason: 'text_empty' } as never),
    ).toBe(
      'Attached my CV “cv.pdf”. (ZUILT stored it, but no text was found in it (is it a scanned image?).)',
    );
    expect(
      attachedCvMessage('cv.pdf', { ...used, extraction: 'failed', reason: 'odd' } as never),
    ).toMatch(/could not be read/);
    expect(attachedCvMessage('cv.pdf', { ...used, extraction: 'not_configured' } as never)).toMatch(
      /not switched on/,
    );
  });
});

describe('attachCv', () => {
  function happyApi() {
    api.mockImplementation(async (path: string) => {
      if (path.endsWith('/cvs/uploads')) {
        return {
          ok: true,
          data: {
            cvId: CV,
            versionId: VERSION,
            upload: {
              signedUrl: 'https://storage.test/put',
              method: 'PUT',
              headers: { 'x-a': '1' },
            },
          },
        };
      }
      if (path.endsWith('/complete')) return { ok: true, data: {} };
      if (path.endsWith('/use')) return { ok: true, data: used };
      throw new Error(`unexpected ${path}`);
    });
  }

  it('uploads, completes, then uses the version, reporting each step', async () => {
    happyApi();
    const fetcher = vi.fn(async () => new Response(null, { status: 200 }));
    const steps: string[] = [];
    const file = pdf();
    const result = await attachCv(WS, file, (s) => steps.push(s), fetcher as never);

    expect(result).toEqual({ ok: true, used });
    expect(steps).toEqual(['Uploading your CV…', 'Checking the file…', 'Reading your CV…']);
    const ws = `/api/workspaces/${WS}`;
    expect(api.mock.calls.map((c) => c[0])).toEqual([
      `${ws}/cvs/uploads`,
      `${ws}/cvs/${CV}/versions/${VERSION}/complete`,
      `${ws}/cvs/${CV}/versions/${VERSION}/use`,
    ]);
    expect(api.mock.calls[0]![1]).toEqual({
      body: {
        fileName: 'Ada_Lovelace-CV.pdf',
        mimeType: 'application/pdf',
        sizeBytes: file.size,
        title: 'Ada Lovelace CV',
      },
    });
    expect(fetcher).toHaveBeenCalledWith('https://storage.test/put', {
      method: 'PUT',
      headers: { 'x-a': '1' },
      body: file,
    });
  });

  it('refuses a wrong file without calling the API', async () => {
    const result = await attachCv(WS, pdf('cv.png'), () => {}, vi.fn() as never);
    expect(result.ok).toBe(false);
    expect(api).not.toHaveBeenCalled();
  });

  it('stops when the storage upload fails, before completing', async () => {
    happyApi();
    const failed = await attachCv(
      WS,
      pdf(),
      () => {},
      vi.fn(async () => new Response(null, { status: 500 })) as never,
    );
    expect(failed).toEqual({ ok: false, message: 'The CV could not be uploaded. Try again.' });
    const offline = await attachCv(
      WS,
      pdf(),
      () => {},
      vi.fn(async () => {
        throw new TypeError('offline');
      }) as never,
    );
    expect(offline.ok).toBe(false);
    expect(api.mock.calls.some((c) => String(c[0]).endsWith('/complete'))).toBe(false);
  });

  it('passes on the server’s message when a step is refused', async () => {
    const failure = { ok: false, error: { code: 'CV_INVALID', message: 'That file is not a CV.' } };
    api.mockImplementation(async (path: string) => {
      if (path.endsWith('/cvs/uploads')) {
        return {
          ok: true,
          data: {
            cvId: CV,
            versionId: VERSION,
            upload: { signedUrl: 'https://storage.test/put', method: 'PUT', headers: {} },
          },
        };
      }
      return failure;
    });
    const result = await attachCv(
      WS,
      pdf(),
      () => {},
      vi.fn(async () => new Response(null, { status: 200 })) as never,
    );
    expect(result).toEqual({ ok: false, message: 'That file is not a CV.', failure });
    expect(api.mock.calls.some((c) => String(c[0]).endsWith('/use'))).toBe(false);
  });
});
