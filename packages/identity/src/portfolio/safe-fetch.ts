import http from 'node:http';
import https from 'node:https';
import type { LookupFunction } from 'node:net';
import { isPublicAddress } from './ip';
import {
  checkParsedUrl,
  resolvePublicAddress,
  systemResolver,
  UrlNotAllowedError,
  type AddressPolicy,
  type Resolver,
} from './url';

/**
 * SSRF-safe HTTP GET for untrusted URLs.
 *
 *  - every hop (the first URL and each redirect) is re-validated statically and its
 *    hostname re-resolved; all addresses must be public;
 *  - the TCP connection is pinned to the checked address through a custom `lookup`
 *    (no second DNS answer can redirect it: no rebinding window);
 *  - redirects are followed manually, at most `maxRedirects`;
 *  - the whole exchange has a deadline and the body a byte cap;
 *  - no cookies, credentials or proxy settings are ever sent.
 */

export interface SafeFetchOptions {
  maxBytes?: number;
  timeoutMs?: number;
  maxRedirects?: number;
  accept?: string;
  resolver?: Resolver;
  isAllowedAddress?: AddressPolicy;
  /** Static URL policy applied to every hop. Default `checkParsedUrl`; tests may widen ports. */
  checkUrl?: (u: URL) => unknown;
}

export interface SafeFetchResult {
  status: number;
  finalUrl: string;
  contentType: string | null;
  body: Buffer;
}

export type SafeFetchFailure =
  'fetch_timeout' | 'fetch_too_large' | 'fetch_failed' | 'too_many_redirects';

export class SafeFetchError extends Error {
  constructor(readonly reason: SafeFetchFailure) {
    super(reason);
    this.name = 'SafeFetchError';
  }
}

export const USER_AGENT = 'ZUILT-PortfolioReader/1.0 (+https://zuilt.app)';

function requestOnce(
  url: URL,
  pinned: { address: string; family: 4 | 6 },
  opts: Required<Pick<SafeFetchOptions, 'maxBytes' | 'accept'>>,
  signal: AbortSignal,
): Promise<{ status: number; location: string | null; contentType: string | null; body: Buffer }> {
  const lookup: LookupFunction = (_hostname, options, callback) => {
    if ((options as { all?: boolean }).all) {
      (callback as unknown as (e: null, a: { address: string; family: number }[]) => void)(null, [
        { address: pinned.address, family: pinned.family },
      ]);
    } else {
      callback(null, pinned.address, pinned.family);
    }
  };
  const client = url.protocol === 'https:' ? https : http;
  return new Promise((resolve, reject) => {
    const req = client.request(
      url,
      {
        method: 'GET',
        lookup,
        signal,
        agent: false,
        headers: {
          'user-agent': USER_AGENT,
          accept: opts.accept,
          'accept-encoding': 'identity',
        },
      },
      (res) => {
        const status = res.statusCode ?? 0;
        const location = typeof res.headers.location === 'string' ? res.headers.location : null;
        const contentType = res.headers['content-type'] ?? null;
        if (status >= 300 && status < 400) {
          res.resume();
          resolve({ status, location, contentType, body: Buffer.alloc(0) });
          return;
        }
        const declared = Number(res.headers['content-length']);
        if (Number.isFinite(declared) && declared > opts.maxBytes) {
          req.destroy();
          reject(new SafeFetchError('fetch_too_large'));
          return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > opts.maxBytes) {
            req.destroy();
            reject(new SafeFetchError('fetch_too_large'));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () =>
          resolve({ status, location, contentType, body: Buffer.concat(chunks) }),
        );
        res.on('error', () => reject(new SafeFetchError('fetch_failed')));
      },
    );
    req.on('error', (error) => {
      if (error instanceof SafeFetchError) reject(error);
      else reject(new SafeFetchError(signal.aborted ? 'fetch_timeout' : 'fetch_failed'));
    });
    req.end();
  });
}

/** GET `rawUrl` safely. Throws UrlNotAllowedError (policy) or SafeFetchError (transport). */
export async function safeFetch(
  rawUrl: string,
  options: SafeFetchOptions = {},
): Promise<SafeFetchResult> {
  const opts = {
    maxBytes: options.maxBytes ?? 2 * 1024 * 1024,
    timeoutMs: options.timeoutMs ?? 10_000,
    maxRedirects: options.maxRedirects ?? 3,
    accept: options.accept ?? 'text/html,text/plain;q=0.9,*/*;q=0.1',
    resolver: options.resolver ?? systemResolver,
    isAllowedAddress: options.isAllowedAddress ?? isPublicAddress,
    checkUrl: options.checkUrl ?? checkParsedUrl,
  };
  const deadline = AbortSignal.timeout(opts.timeoutMs);
  let current: URL;
  try {
    current = new URL(rawUrl);
  } catch {
    throw new UrlNotAllowedError('invalid_url');
  }
  for (let hop = 0; ; hop++) {
    opts.checkUrl(current); // throws UrlNotAllowedError
    const pinned = await resolvePublicAddress(
      current.hostname,
      opts.resolver,
      opts.isAllowedAddress,
    );
    if (deadline.aborted) throw new SafeFetchError('fetch_timeout');
    const res = await requestOnce(current, pinned, opts, deadline);
    if (res.status >= 300 && res.status < 400 && res.location) {
      if (hop >= opts.maxRedirects) throw new SafeFetchError('too_many_redirects');
      try {
        current = new URL(res.location, current);
      } catch {
        throw new UrlNotAllowedError('invalid_url');
      }
      continue;
    }
    return {
      status: res.status,
      finalUrl: current.toString(),
      contentType: res.contentType,
      body: res.body,
    };
  }
}
