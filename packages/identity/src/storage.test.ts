import { describe, expect, it } from 'vitest';
import { StorageError, SupabaseCvStorage } from './storage';

/** Request shapes for the Supabase Storage REST adapter (injected fetch; no live call). */
describe('SupabaseCvStorage', () => {
  const token = 'user-access-token-xyz';
  const anon = 'anon-key-0000000000000000000';
  function make(handler: (url: string, init: RequestInit) => Response) {
    const calls: { url: string; init: RequestInit }[] = [];
    const storage = new SupabaseCvStorage({
      supabaseUrl: 'https://proj.supabase.co/',
      anonKey: anon,
      accessToken: token,
      bucket: 'cv-files',
      fetch: async (url, init) => {
        calls.push({ url, init });
        return handler(url, init);
      },
    });
    return { storage, calls };
  }
  const path = 'ws-id/cv-id/ver-id.pdf';

  it('signs uploads with the user token (RLS applies), never upserting', async () => {
    const { storage, calls } = make(() =>
      Response.json({ url: `/object/upload/sign/cv-files/${path}?token=abc` }),
    );
    const signed = await storage.createSignedUploadUrl(path);
    expect(signed.signedUrl).toBe(
      `https://proj.supabase.co/storage/v1/object/upload/sign/cv-files/${path}?token=abc`,
    );
    const { url, init } = calls[0]!;
    expect(url).toBe(`https://proj.supabase.co/storage/v1/object/upload/sign/cv-files/${path}`);
    expect(init.method).toBe('POST');
    const headers = init.headers as Record<string, string>;
    expect(headers.authorization).toBe(`Bearer ${token}`);
    expect(headers.apikey).toBe(anon);
    expect(headers['x-upsert']).toBe('false');
    expect(JSON.stringify(storage)).not.toContain(token);
  });

  it('downloads with a size cap and reports missing objects as null', async () => {
    const ok = make(() => new Response(new Uint8Array([1, 2, 3])));
    expect(await ok.storage.download(path, 10)).toEqual(new Uint8Array([1, 2, 3]));
    expect(ok.calls[0]!.url).toBe(
      `https://proj.supabase.co/storage/v1/object/authenticated/cv-files/${path}`,
    );
    const missing = make(() => new Response('{"error":"not_found"}', { status: 400 }));
    expect(await missing.storage.download(path, 10)).toBeNull();
    const big = make(() => new Response(new Uint8Array(50)));
    await expect(big.storage.download(path, 10)).rejects.toMatchObject({
      reason: 'file_too_large',
    });
  });

  it('signs downloads, removes objects and maps refusals', async () => {
    const dl = make(() => Response.json({ signedURL: `/object/sign/cv-files/${path}?token=t` }));
    const url = await dl.storage.createSignedDownloadUrl(path, 60, 'My CV.pdf');
    expect(url).toBe(
      `https://proj.supabase.co/storage/v1/object/sign/cv-files/${path}?token=t&download=My+CV.pdf`,
    );
    expect(JSON.parse(String(dl.calls[0]!.init.body))).toEqual({ expiresIn: 60 });

    const rm = make(() => Response.json([]));
    await rm.storage.remove([path]);
    expect(rm.calls[0]!.init.method).toBe('DELETE');
    expect(JSON.parse(String(rm.calls[0]!.init.body))).toEqual({ prefixes: [path] });

    const denied = make(() => new Response('', { status: 403 }));
    const error = await denied.storage.remove([path]).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(StorageError);
    expect((error as StorageError).reason).toBe('storage_denied');
  });
});
