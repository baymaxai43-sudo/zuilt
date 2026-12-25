import { AppError } from '@zuilt/errors';

/**
 * CV file storage behind an interface. The production adapter talks to Supabase
 * Storage's REST API **with the signed-in user's access token** (plus the anon key),
 * so the bucket's RLS policies (migration 20261225300000) decide every operation:
 *   - sign upload: only for the exact path of a pending version the user started,
 *   - read: members of the workspace, for live versions,
 *   - delete: members, only for objects no live version references.
 * No service-role key is involved. The bucket is private; browsers only ever get
 * short-lived signed URLs.
 */

export interface SignedUpload {
  /** Absolute URL the browser PUTs the file to (token embedded). */
  signedUrl: string;
  path: string;
  expiresAt: string;
}

export interface CvStorage {
  readonly bucket: string;
  createSignedUploadUrl(path: string): Promise<SignedUpload>;
  /** Download the object; `null` when it does not exist. Throws if larger than maxBytes. */
  download(path: string, maxBytes: number): Promise<Uint8Array | null>;
  createSignedDownloadUrl(
    path: string,
    expiresInSeconds: number,
    downloadName: string,
  ): Promise<string>;
  remove(paths: string[]): Promise<void>;
}

export class StorageError extends AppError {
  constructor(
    readonly reason: 'storage_unavailable' | 'storage_denied' | 'file_too_large',
    cause?: unknown,
  ) {
    super(
      reason === 'file_too_large' ? 'VALIDATION_ERROR' : 'UPSTREAM_ERROR',
      storageMessage(reason),
      {
        details: { reason },
        cause,
        expose: true,
      },
    );
    this.name = 'StorageError';
  }
}

function storageMessage(reason: string): string {
  if (reason === 'file_too_large') return 'The file is larger than 10 MB.';
  if (reason === 'storage_denied') return 'File storage refused this operation.';
  return 'File storage is unavailable right now. Try again shortly.';
}

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

export interface SupabaseStorageConfig {
  supabaseUrl: string;
  anonKey: string;
  /** The signed-in user's access token (RLS applies). */
  accessToken: string;
  bucket: string;
  fetch?: FetchLike;
  timeoutMs?: number;
}

const encodePath = (path: string) => path.split('/').map(encodeURIComponent).join('/');

/** Supabase Storage REST adapter (verified against the live project: deferred). */
export class SupabaseCvStorage implements CvStorage {
  readonly bucket: string;
  readonly #base: string;
  readonly #anonKey: string;
  readonly #token: string;
  readonly #fetch: FetchLike;
  readonly #timeoutMs: number;

  constructor(config: SupabaseStorageConfig) {
    this.bucket = config.bucket;
    this.#base = `${config.supabaseUrl.replace(/\/+$/, '')}/storage/v1`;
    this.#anonKey = config.anonKey;
    this.#token = config.accessToken;
    this.#fetch = config.fetch ?? ((input, init) => fetch(input, init));
    this.#timeoutMs = config.timeoutMs ?? 20_000;
  }

  async #call(path: string, init: RequestInit & { json?: unknown }): Promise<Response> {
    const headers: Record<string, string> = {
      apikey: this.#anonKey,
      authorization: `Bearer ${this.#token}`,
      ...(init.headers as Record<string, string> | undefined),
    };
    if (init.json !== undefined) headers['content-type'] = 'application/json';
    try {
      return await this.#fetch(`${this.#base}${path}`, {
        method: init.method ?? 'GET',
        headers,
        body: init.json === undefined ? null : JSON.stringify(init.json),
        signal: AbortSignal.timeout(this.#timeoutMs),
      });
    } catch (error) {
      throw new StorageError('storage_unavailable', error);
    }
  }

  async #fail(res: Response): Promise<never> {
    await res.body?.cancel().catch(() => undefined);
    throw new StorageError(
      res.status === 401 || res.status === 403 ? 'storage_denied' : 'storage_unavailable',
    );
  }

  async createSignedUploadUrl(path: string): Promise<SignedUpload> {
    const res = await this.#call(`/object/upload/sign/${this.bucket}/${encodePath(path)}`, {
      method: 'POST',
      headers: { 'x-upsert': 'false' },
      json: {},
    });
    if (!res.ok) return this.#fail(res);
    const body = (await res.json().catch(() => ({}))) as { url?: string };
    if (typeof body.url !== 'string' || !body.url.startsWith('/')) {
      throw new StorageError('storage_unavailable');
    }
    // Supabase signed upload URLs are valid for two hours; our pending version expires sooner.
    return {
      signedUrl: `${this.#base}${body.url}`,
      path,
      expiresAt: new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString(),
    };
  }

  async download(path: string, maxBytes: number): Promise<Uint8Array | null> {
    const res = await this.#call(`/object/authenticated/${this.bucket}/${encodePath(path)}`, {});
    if (res.status === 404 || res.status === 400) {
      await res.body?.cancel().catch(() => undefined);
      return null; // Supabase answers 400 "Object not found" for missing objects
    }
    if (!res.ok) return this.#fail(res);
    const declared = Number(res.headers.get('content-length'));
    if (Number.isFinite(declared) && declared > maxBytes) {
      await res.body?.cancel().catch(() => undefined);
      throw new StorageError('file_too_large');
    }
    const reader = res.body?.getReader();
    if (!reader) return new Uint8Array(await res.arrayBuffer());
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new StorageError('file_too_large');
      }
      chunks.push(value);
    }
    const out = new Uint8Array(size);
    let offset = 0;
    for (const c of chunks) {
      out.set(c, offset);
      offset += c.length;
    }
    return out;
  }

  async createSignedDownloadUrl(path: string, expiresInSeconds: number, downloadName: string) {
    const res = await this.#call(`/object/sign/${this.bucket}/${encodePath(path)}`, {
      method: 'POST',
      json: { expiresIn: expiresInSeconds },
    });
    if (!res.ok) return this.#fail(res);
    const body = (await res.json().catch(() => ({}))) as { signedURL?: string };
    if (typeof body.signedURL !== 'string' || !body.signedURL.startsWith('/')) {
      throw new StorageError('storage_unavailable');
    }
    const url = new URL(`${this.#base}${body.signedURL}`);
    url.searchParams.set('download', downloadName);
    return url.toString();
  }

  async remove(paths: string[]): Promise<void> {
    if (paths.length === 0) return;
    const res = await this.#call(`/object/${this.bucket}`, {
      method: 'DELETE',
      json: { prefixes: paths },
    });
    if (!res.ok) return this.#fail(res);
    await res.body?.cancel().catch(() => undefined);
  }

  toJSON() {
    return { bucket: this.bucket };
  }
}
