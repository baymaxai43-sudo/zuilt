/**
 * TEST-ONLY stand-ins for the external providers. Import from
 * `@zuilt/opportunities/testing`, never from application code. They answer with the
 * simulated results a test scripts, so tests can exercise the real pipeline without a
 * search API key; nothing here is ever shown to users as real data.
 */
import { PortfolioFetchError } from '@zuilt/identity';
import type { ListingPageFetcher } from './pipeline';
import type { ListingPage } from './normalize';
import {
  SearchError,
  type PlaceResult,
  type PlacesResponse,
  type SearchProvider,
  type SearchResponse,
  type SearchResult,
} from './search';

export class TestOnlySimulatedSearchProvider implements SearchProvider {
  readonly name = 'serper';
  readonly queries: string[] = [];
  readonly placeQueries: { query: string; location: string | null }[] = [];
  constructor(
    private readonly answer: (query: string) => SearchResult[] | SearchError,
    private readonly now: () => Date = () => new Date(),
    private readonly placesAnswer: (query: string) => PlaceResult[] | SearchError = () => [],
  ) {}
  isConfigured() {
    return true;
  }
  async search(query: string): Promise<SearchResponse> {
    this.queries.push(query);
    const out = this.answer(query);
    if (out instanceof SearchError) throw out;
    return { results: out, fetchedAt: this.now() };
  }
  async places(query: string, options: { location?: string | null } = {}): Promise<PlacesResponse> {
    this.placeQueries.push({ query, location: options.location ?? null });
    const out = this.placesAnswer(query);
    if (out instanceof SearchError) throw out;
    return { places: out, fetchedAt: this.now() };
  }
}

export const simulatedPlace = (over: Partial<PlaceResult> & { title: string }): PlaceResult => ({
  address: '12 Admiralty Way, Lekki, Lagos',
  website: null,
  category: 'Software company',
  position: 1,
  ...over,
});

export const simulatedResult = (over: Partial<SearchResult> & { url: string }): SearchResult => ({
  title: 'Frontend Developer at Acme',
  snippet: 'Acme is hiring a Frontend Developer (React, TypeScript). Remote. Full-time.',
  date: null,
  position: 1,
  ...over,
});

/** Pages by URL; a string value is the reason the fetch fails with. */
export class TestOnlyPageFetcher implements ListingPageFetcher {
  readonly configured = true;
  readonly fetched: string[] = [];
  constructor(private readonly pages: Record<string, ListingPage | string>) {}
  async fetch(url: string): Promise<ListingPage> {
    this.fetched.push(url);
    const page = this.pages[url];
    if (page === undefined) throw new PortfolioFetchError('fetch_failed');
    if (typeof page === 'string') throw new PortfolioFetchError(page as never);
    return page;
  }
}

export const NO_PAGES: ListingPageFetcher = {
  configured: false,
  fetch: () => Promise.reject(new PortfolioFetchError('fetch_not_configured')),
};
