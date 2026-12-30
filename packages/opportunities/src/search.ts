/**
 * Web search behind a provider interface (spec §8 "search providers"). Serper is the
 * first adapter; without SERPER_API_KEY the unconfigured provider reports
 * `search_not_configured` and discovery says so honestly. No provider ever returns
 * invented results: what comes back is exactly what the search API answered.
 */

export interface SearchResult {
  title: string;
  url: string;
  snippet: string;
  /** Date text the search engine showed, if any ("3 days ago"). Informational. */
  date: string | null;
  position: number;
}

export interface SearchResponse {
  results: SearchResult[];
  /** When the provider answered (the retrieval time recorded for each result). */
  fetchedAt: Date;
}

export interface SearchOptions {
  num?: number;
  /** Two-letter country code for result localisation, when known. */
  country?: string | null;
  signal?: AbortSignal;
}

/** A local business from a places search (phase 4: local businesses as targets). */
export interface PlaceResult {
  title: string;
  address: string | null;
  website: string | null;
  category: string | null;
  position: number;
}

export interface PlacesResponse {
  places: PlaceResult[];
  fetchedAt: Date;
}

export interface PlacesOptions {
  num?: number;
  /** Free-text place, e.g. "Lagos, Nigeria". */
  location?: string | null;
  signal?: AbortSignal;
}

export interface SearchProvider {
  readonly name: string;
  isConfigured(): boolean;
  search(query: string, options?: SearchOptions): Promise<SearchResponse>;
  /** Local businesses (optional: providers without a places search leave it out). */
  places?(query: string, options?: PlacesOptions): Promise<PlacesResponse>;
}

export type SearchFailureReason =
  'search_not_configured' | 'search_rate_limited' | 'search_failed' | 'search_timeout';

export class SearchError extends Error {
  constructor(readonly reason: SearchFailureReason) {
    super(reason);
    this.name = 'SearchError';
  }
}

export class UnconfiguredSearchProvider implements SearchProvider {
  readonly name = 'none';
  isConfigured() {
    return false;
  }
  search(): Promise<SearchResponse> {
    return Promise.reject(new SearchError('search_not_configured'));
  }
}

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

export interface SerperConfig {
  apiKey: string | undefined;
  apiUrl: string;
  fetch?: FetchLike;
  timeoutMs?: number;
  now?: () => Date;
}

interface SerperOrganic {
  title?: unknown;
  link?: unknown;
  snippet?: unknown;
  date?: unknown;
  position?: unknown;
}

const str = (v: unknown, max: number): string =>
  typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : '';

/**
 * Serper (`POST /search`) adapter. Not exercised against the live API (no key was
 * provided); covered by tests with simulated responses. The key is sent only to the
 * configured Serper URL, in a header, and never serialised or logged.
 */
export class SerperSearchProvider implements SearchProvider {
  readonly name = 'serper';
  readonly #apiKey: string | undefined;
  readonly #apiUrl: string;
  readonly #fetch: FetchLike;
  readonly #timeoutMs: number;
  readonly #now: () => Date;

  constructor(config: SerperConfig) {
    this.#apiKey = config.apiKey;
    this.#apiUrl = config.apiUrl.replace(/\/+$/, '');
    this.#fetch = config.fetch ?? ((input, init) => fetch(input, init));
    this.#timeoutMs = config.timeoutMs ?? 15_000;
    this.#now = config.now ?? (() => new Date());
  }

  isConfigured() {
    return Boolean(this.#apiKey);
  }

  async search(query: string, options: SearchOptions = {}): Promise<SearchResponse> {
    if (!this.isConfigured()) throw new SearchError('search_not_configured');
    const timeout = AbortSignal.timeout(this.#timeoutMs);
    const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
    const body: Record<string, unknown> = {
      q: query.slice(0, 300),
      num: Math.min(Math.max(options.num ?? 10, 1), 20),
    };
    if (options.country && /^[a-z]{2}$/i.test(options.country))
      body.gl = options.country.toLowerCase();
    let res: Response;
    try {
      res = await this.#fetch(`${this.#apiUrl}/search`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': this.#apiKey! },
        body: JSON.stringify(body),
        signal,
      });
    } catch {
      throw new SearchError(timeout.aborted ? 'search_timeout' : 'search_failed');
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      throw new SearchError(res.status === 429 ? 'search_rate_limited' : 'search_failed');
    }
    let payload: { organic?: unknown };
    try {
      payload = (await res.json()) as { organic?: unknown };
    } catch {
      throw new SearchError('search_failed');
    }
    const organic = Array.isArray(payload.organic) ? (payload.organic as SerperOrganic[]) : [];
    const results: SearchResult[] = [];
    organic.forEach((o, i) => {
      const url = str(o.link, 2048);
      const title = str(o.title, 300);
      if (!url || !title) return;
      results.push({
        title,
        url,
        snippet: str(o.snippet, 1000),
        date: str(o.date, 60) || null,
        position: typeof o.position === 'number' ? o.position : i + 1,
      });
    });
    return { results, fetchedAt: this.#now() };
  }

  /** Serper places (`POST /places`): local businesses with their website, as Serper answered. */
  async places(query: string, options: PlacesOptions = {}): Promise<PlacesResponse> {
    if (!this.isConfigured()) throw new SearchError('search_not_configured');
    const timeout = AbortSignal.timeout(this.#timeoutMs);
    const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
    const body: Record<string, unknown> = {
      q: query.slice(0, 300),
      num: Math.min(Math.max(options.num ?? 10, 1), 20),
    };
    if (options.location?.trim()) body.location = options.location.trim().slice(0, 200);
    let res: Response;
    try {
      res = await this.#fetch(`${this.#apiUrl}/places`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': this.#apiKey! },
        body: JSON.stringify(body),
        signal,
      });
    } catch {
      throw new SearchError(timeout.aborted ? 'search_timeout' : 'search_failed');
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      throw new SearchError(res.status === 429 ? 'search_rate_limited' : 'search_failed');
    }
    let payload: { places?: unknown };
    try {
      payload = (await res.json()) as { places?: unknown };
    } catch {
      throw new SearchError('search_failed');
    }
    const raw = Array.isArray(payload.places) ? (payload.places as Record<string, unknown>[]) : [];
    const places: PlaceResult[] = [];
    raw.forEach((p, i) => {
      const title = str(p.title, 200);
      if (!title) return;
      places.push({
        title,
        address: str(p.address, 200) || null,
        website: str(p.website, 2048) || null,
        category: str(p.category, 120) || null,
        position: typeof p.position === 'number' ? p.position : i + 1,
      });
    });
    return { places, fetchedAt: this.#now() };
  }

  toJSON() {
    return { name: this.name, configured: this.isConfigured() };
  }
}
