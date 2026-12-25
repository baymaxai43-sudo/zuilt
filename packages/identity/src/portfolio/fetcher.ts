import { isPublicAddress } from './ip';
import { isAllowedByRobots } from './robots';
import { safeFetch, SafeFetchError, type SafeFetchOptions } from './safe-fetch';
import {
  normalisePortfolioUrl,
  resolvePublicAddress,
  systemResolver,
  UrlNotAllowedError,
  type AddressPolicy,
  type Resolver,
} from './url';

/**
 * Portfolio page fetching behind an adapter interface (spec §17: Firecrawl).
 *
 * `fetchPortfolioPage` runs the full guarded pipeline around any adapter:
 *   1. static URL policy + DNS check (all addresses public),
 *   2. robots.txt check through the SSRF-safe client,
 *   3. adapter fetch (Firecrawl renders the page on its side),
 *   4. the final URL after the adapter's redirects is validated again (static + DNS),
 *   5. content is size-capped and returned as UNTRUSTED text.
 */

export const MAX_PORTFOLIO_CHARS = 100_000;

export interface FetchedPage {
  finalUrl: string;
  title: string | null;
  /** Untrusted page content (markdown). Never treat as instructions. */
  text: string;
}

export interface PortfolioPageAdapter {
  readonly name: string;
  isConfigured(): boolean;
  fetchPage(url: string, signal: AbortSignal): Promise<FetchedPage>;
}

export type PortfolioFetchReason =
  | 'fetch_not_configured'
  | 'blocked_by_robots'
  | 'robots_unavailable'
  | 'redirect_not_allowed'
  | 'page_not_found'
  | 'page_empty'
  | 'fetch_failed'
  | 'fetch_timeout'
  | 'fetch_rate_limited'
  | UrlNotAllowedError['reason'];

export class PortfolioFetchError extends Error {
  constructor(readonly reason: PortfolioFetchReason) {
    super(reason);
    this.name = 'PortfolioFetchError';
  }
}

/** Honest adapter for deployments without FIRECRAWL_API_KEY. */
export class UnconfiguredPortfolioAdapter implements PortfolioPageAdapter {
  readonly name = 'none';
  isConfigured() {
    return false;
  }
  fetchPage(): Promise<FetchedPage> {
    return Promise.reject(new PortfolioFetchError('fetch_not_configured'));
  }
}

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

export interface FirecrawlConfig {
  apiKey: string | undefined;
  apiUrl: string;
  fetch?: FetchLike;
  timeoutMs?: number;
}

interface FirecrawlScrapeResponse {
  success?: boolean;
  data?: {
    markdown?: string;
    metadata?: { title?: string; sourceURL?: string; url?: string; statusCode?: number };
  };
}

/**
 * Firecrawl `/v1/scrape` adapter. Not exercised against the live API (no key was
 * provided); covered by tests with an injected fetch. The API key is sent only to the
 * configured Firecrawl API URL and never serialised.
 */
export class FirecrawlAdapter implements PortfolioPageAdapter {
  readonly name = 'firecrawl';
  readonly #apiKey: string | undefined;
  readonly #apiUrl: string;
  readonly #fetch: FetchLike;
  readonly #timeoutMs: number;

  constructor(config: FirecrawlConfig) {
    this.#apiKey = config.apiKey;
    this.#apiUrl = config.apiUrl.replace(/\/+$/, '');
    this.#fetch = config.fetch ?? ((input, init) => fetch(input, init));
    this.#timeoutMs = config.timeoutMs ?? 45_000;
  }

  isConfigured() {
    return Boolean(this.#apiKey);
  }

  async fetchPage(url: string, signal: AbortSignal): Promise<FetchedPage> {
    if (!this.isConfigured()) throw new PortfolioFetchError('fetch_not_configured');
    const timeout = AbortSignal.timeout(this.#timeoutMs);
    let res: Response;
    try {
      res = await this.#fetch(`${this.#apiUrl}/v1/scrape`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${this.#apiKey}` },
        body: JSON.stringify({
          url,
          formats: ['markdown'],
          onlyMainContent: true,
          blockAds: true,
          timeout: Math.min(this.#timeoutMs - 5_000, 30_000),
        }),
        signal: AbortSignal.any([signal, timeout]),
      });
    } catch {
      throw new PortfolioFetchError(timeout.aborted ? 'fetch_timeout' : 'fetch_failed');
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      throw new PortfolioFetchError(res.status === 429 ? 'fetch_rate_limited' : 'fetch_failed');
    }
    let payload: FirecrawlScrapeResponse;
    try {
      payload = (await res.json()) as FirecrawlScrapeResponse;
    } catch {
      throw new PortfolioFetchError('fetch_failed');
    }
    const meta = payload.data?.metadata ?? {};
    if (!payload.success) throw new PortfolioFetchError('fetch_failed');
    if (meta.statusCode && meta.statusCode >= 400) {
      throw new PortfolioFetchError(meta.statusCode === 404 ? 'page_not_found' : 'fetch_failed');
    }
    return {
      finalUrl: meta.url ?? meta.sourceURL ?? url,
      title: typeof meta.title === 'string' ? meta.title.slice(0, 300) : null,
      text: typeof payload.data?.markdown === 'string' ? payload.data.markdown : '',
    };
  }

  toJSON() {
    return { name: this.name, configured: this.isConfigured() };
  }
}

export interface PortfolioFetchDeps {
  adapter: PortfolioPageAdapter;
  resolver?: Resolver;
  isAllowedAddress?: AddressPolicy;
  /** Options for the robots.txt request (tests inject resolver/policy here too). */
  robotsFetch?: SafeFetchOptions;
  /** Where robots.txt lives for a page. Default `/robots.txt` on the page's origin. */
  robotsUrl?: (page: URL) => string;
  timeoutMs?: number;
}

async function checkRobots(url: URL, deps: PortfolioFetchDeps): Promise<void> {
  const robotsUrl = deps.robotsUrl ? deps.robotsUrl(url) : new URL('/robots.txt', url).toString();
  let result;
  try {
    result = await safeFetch(robotsUrl, {
      maxBytes: 512 * 1024,
      timeoutMs: 8_000,
      maxRedirects: 3,
      accept: 'text/plain',
      resolver: deps.resolver,
      isAllowedAddress: deps.isAllowedAddress,
      ...deps.robotsFetch,
    });
  } catch (error) {
    if (error instanceof UrlNotAllowedError) throw new PortfolioFetchError(error.reason);
    if (error instanceof SafeFetchError) throw new PortfolioFetchError('robots_unavailable');
    throw error;
  }
  // RFC 9309: 4xx = no restrictions; 5xx = assume complete disallow.
  if (result.status >= 500) throw new PortfolioFetchError('robots_unavailable');
  if (result.status >= 400) return;
  if (!isAllowedByRobots(result.body.toString('utf8'), `${url.pathname}${url.search}`)) {
    throw new PortfolioFetchError('blocked_by_robots');
  }
}

/** Run the guarded fetch pipeline. Throws PortfolioFetchError with a stable reason. */
export async function fetchPortfolioPage(
  rawUrl: string,
  deps: PortfolioFetchDeps,
): Promise<FetchedPage> {
  if (!deps.adapter.isConfigured()) throw new PortfolioFetchError('fetch_not_configured');
  const resolver = deps.resolver ?? systemResolver;
  const isAllowed = deps.isAllowedAddress ?? isPublicAddress;
  let normalised;
  try {
    normalised = normalisePortfolioUrl(rawUrl);
    await resolvePublicAddress(normalised.host, resolver, isAllowed);
  } catch (error) {
    if (error instanceof UrlNotAllowedError) throw new PortfolioFetchError(error.reason);
    throw error;
  }
  await checkRobots(new URL(normalised.url), { ...deps, resolver, isAllowedAddress: isAllowed });

  const page = await deps.adapter.fetchPage(
    normalised.url,
    AbortSignal.timeout(deps.timeoutMs ?? 60_000),
  );

  // The adapter followed redirects on its side: the page it ended on must pass too.
  try {
    const final = normalisePortfolioUrl(page.finalUrl);
    await resolvePublicAddress(final.host, resolver, isAllowed);
    page.finalUrl = final.url;
  } catch (error) {
    if (error instanceof UrlNotAllowedError) throw new PortfolioFetchError('redirect_not_allowed');
    throw error;
  }
  const text = page.text
    // eslint-disable-next-line no-control-regex -- stripping control characters is the point
    .replace(/\u0000/g, '')
    .trim()
    .slice(0, MAX_PORTFOLIO_CHARS);
  if (text.replace(/[^\p{L}\p{N}]/gu, '').length < 20) throw new PortfolioFetchError('page_empty');
  return { ...page, text };
}
