import type { CampaignContextBundle, CampaignView } from '@zuilt/campaigns';
import { optionLabel } from '@zuilt/campaigns/model';
import { fetchPortfolioPage, PortfolioFetchError, type PortfolioFetchDeps } from '@zuilt/identity';
import {
  buildMatchProfile,
  isExcludedCompany,
  scoreOpportunity,
  type MatchResult,
} from './matching';
import {
  canonicalUrl,
  companyKey,
  COMMON_SKILLS,
  isLikelyListing,
  normalizeListing,
  parseListingTitle,
  type InvalidReason,
  type ListingPage,
  type NormalizedListing,
} from './normalize';
import {
  contactPageUrl,
  extractEmails,
  listingKind,
  normalizeBusiness,
  pickContactEmail,
  placesQuery,
} from './contacts';
import { SearchError, type SearchProvider, type SearchResult } from './search';

/**
 * The discovery pipeline (spec §8): understand the campaign target → search → retrieve
 * the listing page (when a fetcher is configured and robots.txt allows) → validate the
 * URL → normalise → deduplicate (in the database, per campaign) → extract requirements →
 * score against the campaign → store with source attribution. Invalid or unverifiable
 * results are set aside with a reason, never stored as opportunities and never
 * "repaired" with invented details.
 */

export const DISCOVERY_LIMITS = {
  queries: 3,
  resultsPerQuery: 10,
  maxResults: 30,
  pageFetches: 8,
  /** Minimum gap between two requests to the same host (politeness). */
  hostGapMs: 1_000,
  researchCompanies: 5,
  researchNotes: 5,
  researchFreshDays: 14,
  /** Phase 4 (find targets): one gig query, and local businesses from a places search. */
  gigQueries: 1,
  places: 8,
  businessPageFetches: 8,
} as const;

export type DiscoveryLimits = { [K in keyof typeof DISCOVERY_LIMITS]: number };

// ---------------------------------------------------------------------------
// Listing pages: the M4 guarded fetch (SSRF-safe, robots.txt, Firecrawl adapter)
// ---------------------------------------------------------------------------

export interface ListingPageFetcher {
  readonly configured: boolean;
  /** Throws PortfolioFetchError with a stable reason. */
  fetch(url: string): Promise<ListingPage>;
}

export function createListingPageFetcher(deps: PortfolioFetchDeps): ListingPageFetcher {
  return {
    configured: deps.adapter.isConfigured(),
    fetch: (url) => fetchPortfolioPage(url, { timeoutMs: 45_000, ...deps }),
  };
}

const INVALID_PAGE_REASONS = new Set<string>([
  'page_not_found',
  'page_empty',
  'redirect_not_allowed',
]);
const URL_REFUSALS = new Set<string>([
  'invalid_url',
  'scheme_not_allowed',
  'credentials_not_allowed',
  'port_not_allowed',
  'ip_literal_not_allowed',
  'host_not_allowed',
  'url_too_long',
  'dns_failed',
  'address_not_allowed',
]);

// ---------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------

/** Search queries from the campaign target (at most `DISCOVERY_LIMITS.queries`). */
export function buildDiscoveryQueries(
  campaign: Pick<
    CampaignView,
    'targetRole' | 'targetLocation' | 'workArrangements' | 'employmentTypes' | 'targetCompanies'
  >,
  max: number = DISCOVERY_LIMITS.queries,
): string[] {
  const role = campaign.targetRole.trim();
  const remoteOnly =
    campaign.workArrangements.length === 1 && campaign.workArrangements[0] === 'remote';
  const place = remoteOnly ? 'remote' : (campaign.targetLocation?.trim() ?? '');
  const type =
    campaign.employmentTypes.length === 1
      ? optionLabel(campaign.employmentTypes[0]!).toLowerCase()
      : '';
  const queries = [
    `${role} job ${place}`,
    `${role} ${type} vacancy apply ${place}`,
    campaign.targetCompanies.length
      ? `${role} careers ${campaign.targetCompanies
          .slice(0, 2)
          .map((c) => `"${c}"`)
          .join(' OR ')}`
      : `hiring ${role} ${place}`,
  ];
  return [...new Set(queries.map((q) => q.replace(/\s+/g, ' ').trim().slice(0, 300)))].slice(
    0,
    max,
  );
}

/** The gig query (freelance / contract work for the role). */
export function buildGigQuery(role: string, location: string | null): string {
  return `freelance ${role.trim()} contract gig ${location?.trim() ?? 'remote'}`
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 300);
}

// ---------------------------------------------------------------------------
// Discovery
// ---------------------------------------------------------------------------

export interface DiscoveryCounts {
  resultsFound: number;
  new: number;
  duplicates: number;
  invalid: number;
  excluded: number;
  invalidReasons: Record<string, number>;
}

export type DiscoveryRunStatus = 'completed' | 'failed' | 'not_configured';

/** Where results go. The worker's implementation writes under the job lease. */
export interface DiscoveryWriter {
  begin(provider: string, queries: string[]): Promise<string>;
  record(
    runId: string,
    listing: NormalizedListing,
  ): Promise<{ status: 'new' | 'duplicate'; id: string }>;
  match(opportunityId: string, result: MatchResult): Promise<void>;
  finish(
    runId: string,
    status: DiscoveryRunStatus,
    counts: DiscoveryCounts,
    reason: string | null,
  ): Promise<void>;
}

/**
 * Phase 4: also look for gigs and local businesses, and keep the contact email a company shows.
 * `location` is the resolved search location (chat > CV city); null for remote-only searches.
 */
export interface TargetSearch {
  location: string | null;
}

export interface DiscoveryDeps {
  search: SearchProvider;
  pages: ListingPageFetcher;
  writer: DiscoveryWriter;
  targets?: TargetSearch;
  limits?: Partial<DiscoveryLimits>;
  signal?: AbortSignal;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export interface DiscoveryOutcome {
  runId: string;
  status: DiscoveryRunStatus;
  reason: string | null;
  queries: string[];
  counts: DiscoveryCounts;
  /** New opportunities stored in this run, best match first. */
  top: { id: string; title: string; company: string | null; score: number; verification: string }[];
}

const emptyCounts = (): DiscoveryCounts => ({
  resultsFound: 0,
  new: 0,
  duplicates: 0,
  invalid: 0,
  excluded: 0,
  invalidReasons: {},
});

export function skillVocabulary(bundle: CampaignContextBundle): string[] {
  const profile = buildMatchProfile(bundle);
  return [
    ...profile.requiredSkills,
    ...profile.preferredSkills,
    ...profile.evidenceSkills,
    ...COMMON_SKILLS,
  ];
}

export async function runDiscovery(
  bundle: CampaignContextBundle,
  deps: DiscoveryDeps,
): Promise<DiscoveryOutcome> {
  const limits: DiscoveryLimits = { ...DISCOVERY_LIMITS, ...deps.limits };
  const sleep = deps.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const now = deps.now ?? Date.now;
  const campaign = bundle.campaign;
  const profile = buildMatchProfile(bundle);
  const vocabulary = skillVocabulary(bundle);
  const targets = deps.targets ?? null;
  const searchCampaign =
    targets?.location && !campaign.targetLocation
      ? { ...campaign, targetLocation: targets.location }
      : campaign;
  const jobQueries = buildDiscoveryQueries(searchCampaign, limits.queries);
  const gigQueries =
    targets && limits.gigQueries > 0
      ? [buildGigQuery(campaign.targetRole, targets.location)].filter(
          (q) => !jobQueries.includes(q),
        )
      : [];
  const placeQuery =
    targets?.location && limits.places > 0 && deps.search.places
      ? placesQuery(campaign.targetRole, campaign.targetIndustry)
      : null;
  const queries = [...jobQueries, ...gigQueries].slice(0, 4);
  const recordedQueries = placeQuery
    ? [...queries, `${placeQuery} near ${targets!.location}`.slice(0, 300)]
    : queries;
  const counts = emptyCounts();
  const invalid = (reason: InvalidReason | string) => {
    counts.invalid += 1;
    counts.invalidReasons[reason] = (counts.invalidReasons[reason] ?? 0) + 1;
  };
  const top: DiscoveryOutcome['top'] = [];

  if (!deps.search.isConfigured()) {
    const runId = await deps.writer.begin(deps.search.name, recordedQueries);
    await deps.writer.finish(runId, 'not_configured', counts, 'search_not_configured');
    return {
      runId,
      status: 'not_configured',
      reason: 'search_not_configured',
      queries: recordedQueries,
      counts,
      top,
    };
  }

  const runId = await deps.writer.begin(deps.search.name, recordedQueries);

  // 1. Search. One failing query does not stop the others.
  const found: { result: SearchResult; query: string; fetchedAt: Date }[] = [];
  const seenUrls = new Set<string>();
  let failures = 0;
  let lastFailure: string | null = null;
  for (const query of queries) {
    deps.signal?.throwIfAborted();
    try {
      const res = await deps.search.search(query, {
        num: limits.resultsPerQuery,
        signal: deps.signal,
      });
      for (const result of res.results) {
        counts.resultsFound += 1;
        let key: string;
        try {
          key = canonicalUrl(result.url).urlKey;
        } catch {
          invalid('url_not_allowed');
          continue;
        }
        if (seenUrls.has(key)) {
          counts.duplicates += 1;
          continue;
        }
        seenUrls.add(key);
        if (found.length < limits.maxResults)
          found.push({ result, query, fetchedAt: res.fetchedAt });
      }
    } catch (error) {
      if (!(error instanceof SearchError)) throw error;
      failures += 1;
      lastFailure = error.reason;
    }
  }
  if (failures === queries.length && !placeQuery) {
    await deps.writer.finish(runId, 'failed', counts, lastFailure ?? 'search_failed');
    return {
      runId,
      status: 'failed',
      reason: lastFailure ?? 'search_failed',
      queries: recordedQueries,
      counts,
      top,
    };
  }

  // 2. Each result: validate, open the page when allowed, normalise, store, score.
  const lastHit = new Map<string, number>();
  let fetches = 0;
  for (const { result, query, fetchedAt } of found) {
    deps.signal?.throwIfAborted();
    if (!isLikelyListing(result.title, result.url)) {
      invalid('not_a_listing');
      continue;
    }
    if (isExcludedCompany(parseListingTitle(result.title).company, profile.excludedCompanies)) {
      counts.excluded += 1;
      continue;
    }

    let page: ListingPage | null = null;
    let pageNote: string | null = deps.pages.configured ? null : 'page_fetch_not_configured';
    let pageFetchedAt = fetchedAt;
    if (deps.pages.configured && fetches < limits.pageFetches) {
      fetches += 1;
      const host = canonicalUrl(result.url).host;
      const wait = (lastHit.get(host) ?? -Infinity) + limits.hostGapMs - now();
      if (wait > 0) await sleep(wait);
      lastHit.set(host, now());
      try {
        page = await deps.pages.fetch(result.url);
        pageFetchedAt = new Date(now());
      } catch (error) {
        if (!(error instanceof PortfolioFetchError)) throw error;
        if (INVALID_PAGE_REASONS.has(error.reason)) {
          invalid(error.reason);
          continue;
        }
        if (URL_REFUSALS.has(error.reason)) {
          invalid('url_not_allowed');
          continue;
        }
        // Robots disallow, robots unavailable, fetch failures: keep the search result as
        // an unverified listing (the page itself was not read).
        pageNote = error.reason;
      }
    } else if (deps.pages.configured) {
      pageNote = 'page_fetch_limit';
    }

    const normalized = normalizeListing({
      source: result,
      page,
      pageNote,
      provider: deps.search.name,
      searchQuery: query,
      fetchedAt: pageFetchedAt,
      skillVocabulary: vocabulary,
      targetLocation: campaign.targetLocation,
    });
    if (!normalized.ok) {
      invalid(normalized.reason);
      continue;
    }
    const listing = normalized.listing;
    if (isExcludedCompany(listing.company, profile.excludedCompanies)) {
      counts.excluded += 1;
      continue;
    }
    if (targets) {
      listing.targetKind = listingKind(listing);
      // Only an address printed on the listing page ZUILT opened (never guessed).
      if (page) {
        const email = pickContactEmail(extractEmails(page.text), null);
        if (email) {
          listing.contactEmail = email;
          listing.contactSourceUrl = listing.sourceUrl;
        }
      }
    }
    const stored = await deps.writer.record(runId, listing);
    if (stored.status === 'duplicate') {
      counts.duplicates += 1;
      continue;
    }
    counts.new += 1;
    const match = scoreOpportunity(listing, profile);
    await deps.writer.match(stored.id, match);
    top.push({
      id: stored.id,
      title: listing.title,
      company: listing.company,
      score: match.score,
      verification: listing.verification,
    });
  }
  // 3. Local businesses (phase 4): a places search near the location, then each business's
  // own website (and its /contact page) for a public contact email.
  if (placeQuery && deps.search.places) {
    let places: Awaited<ReturnType<NonNullable<SearchProvider['places']>>> | null = null;
    try {
      places = await deps.search.places(placeQuery, {
        location: targets!.location,
        num: limits.places,
        signal: deps.signal,
      });
    } catch (error) {
      if (!(error instanceof SearchError)) throw error;
      failures += 1;
      lastFailure = error.reason;
    }
    let siteFetches = 0;
    for (const place of places?.places.slice(0, limits.places) ?? []) {
      deps.signal?.throwIfAborted();
      counts.resultsFound += 1;
      if (isExcludedCompany(place.title, profile.excludedCompanies)) {
        counts.excluded += 1;
        continue;
      }
      const listing = normalizeBusiness(place, {
        targetRole: campaign.targetRole,
        provider: deps.search.name,
        searchQuery: placeQuery,
        fetchedAt: places!.fetchedAt,
      });
      if (!listing) {
        invalid('no_website');
        continue;
      }
      listing.targetKind = 'business';
      if (deps.pages.configured) {
        for (const url of [listing.sourceUrl, contactPageUrl(listing.sourceUrl)]) {
          if (!url || listing.contactEmail || siteFetches >= limits.businessPageFetches) break;
          siteFetches += 1;
          const host = canonicalUrl(url).host;
          const wait = (lastHit.get(host) ?? -Infinity) + limits.hostGapMs - now();
          if (wait > 0) await sleep(wait);
          lastHit.set(host, now());
          try {
            const site = await deps.pages.fetch(url);
            if (url === listing.sourceUrl) {
              listing.verification = 'verified';
              listing.verificationNote = null;
              listing.retrievedVia = 'listing_page';
              if (!listing.description && site.text.trim()) {
                listing.description = site.text.replace(/\s+/g, ' ').trim().slice(0, 1200);
              }
            }
            const email = pickContactEmail(extractEmails(site.text), listing.sourceUrl);
            if (email) {
              listing.contactEmail = email;
              listing.contactSourceUrl = site.finalUrl || url;
            }
          } catch (error) {
            if (!(error instanceof PortfolioFetchError)) throw error;
          }
        }
      }
      const stored = await deps.writer.record(runId, listing);
      if (stored.status === 'duplicate') {
        counts.duplicates += 1;
        continue;
      }
      counts.new += 1;
      const match = scoreOpportunity(listing, profile);
      await deps.writer.match(stored.id, match);
      top.push({
        id: stored.id,
        title: listing.title,
        company: listing.company,
        score: match.score,
        verification: listing.verification,
      });
    }
    if (failures === queries.length + 1) {
      await deps.writer.finish(runId, 'failed', counts, lastFailure ?? 'search_failed');
      return {
        runId,
        status: 'failed',
        reason: lastFailure ?? 'search_failed',
        queries: recordedQueries,
        counts,
        top,
      };
    }
  }

  top.sort((a, b) => b.score - a.score);
  await deps.writer.finish(runId, 'completed', counts, null);
  return {
    runId,
    status: 'completed',
    reason: null,
    queries: recordedQueries,
    counts,
    top: top.slice(0, 10),
  };
}

// ---------------------------------------------------------------------------
// Company research
// ---------------------------------------------------------------------------

export interface ResearchNote {
  title: string;
  snippet: string;
  url: string;
}

export function researchQuery(company: string): string {
  return `"${company.slice(0, 200)}" company about`;
}

/** Search results as research notes: valid public URLs only, as the engine showed them. */
export function toResearchNotes(results: SearchResult[], max: number): ResearchNote[] {
  const notes: ResearchNote[] = [];
  const seen = new Set<string>();
  for (const r of results) {
    let url;
    try {
      url = canonicalUrl(r.url);
    } catch {
      continue;
    }
    if (seen.has(url.urlKey)) continue;
    seen.add(url.urlKey);
    notes.push({ title: r.title.slice(0, 300), snippet: r.snippet.slice(0, 600), url: url.url });
    if (notes.length >= max) break;
  }
  return notes;
}

export interface ResearchWriter {
  save(company: { key: string; name: string }, notes: ResearchNote[], query: string): Promise<void>;
}

export interface ResearchOutcome {
  status: 'completed' | 'not_configured' | 'failed';
  reason: string | null;
  researched: { company: string; notes: number }[];
  skipped: number;
}

/** Research up to `limits.researchCompanies` companies not researched recently. */
export async function researchCompanies(
  companies: string[],
  recentlyResearched: ReadonlySet<string>,
  deps: {
    search: SearchProvider;
    writer: ResearchWriter;
    limits?: Partial<DiscoveryLimits>;
    signal?: AbortSignal;
  },
): Promise<ResearchOutcome> {
  const limits: DiscoveryLimits = { ...DISCOVERY_LIMITS, ...deps.limits };
  if (!deps.search.isConfigured()) {
    return {
      status: 'not_configured',
      reason: 'search_not_configured',
      researched: [],
      skipped: 0,
    };
  }
  const todo = new Map<string, string>();
  let skipped = 0;
  for (const name of companies) {
    const key = companyKey(name);
    if (!key || todo.has(key)) continue;
    if (recentlyResearched.has(key)) {
      skipped += 1;
      continue;
    }
    if (todo.size < limits.researchCompanies) todo.set(key, name.trim());
  }
  const researched: ResearchOutcome['researched'] = [];
  let lastFailure: string | null = null;
  for (const [key, name] of todo) {
    deps.signal?.throwIfAborted();
    const query = researchQuery(name);
    try {
      const res = await deps.search.search(query, { num: 8, signal: deps.signal });
      const notes = toResearchNotes(res.results, limits.researchNotes);
      if (notes.length === 0) continue;
      await deps.writer.save({ key, name }, notes, query);
      researched.push({ company: name, notes: notes.length });
    } catch (error) {
      if (!(error instanceof SearchError)) throw error;
      lastFailure = error.reason;
    }
  }
  if (todo.size > 0 && researched.length === 0 && lastFailure) {
    return { status: 'failed', reason: lastFailure, researched, skipped };
  }
  return { status: 'completed', reason: null, researched, skipped };
}
