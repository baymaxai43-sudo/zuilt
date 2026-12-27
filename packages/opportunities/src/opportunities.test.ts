import { describe, expect, it } from 'vitest';
import {
  campaignPermissions,
  type CampaignContextBundle,
  type CampaignView,
} from '@zuilt/campaigns';
import { factLabel, type FactView } from '@zuilt/identity';
import { fromOpportunityDbError } from './errors';
import { buildMatchProfile, parseSalary, scoreOpportunity, type MatchResult } from './matching';
import {
  canonicalUrl,
  companyKey,
  detectDeadline,
  detectEmploymentType,
  detectSalary,
  detectWorkArrangement,
  extractSkills,
  isLikelyListing,
  listingFingerprint,
  normalizeListing,
  parseListingTitle,
  type NormalizedListing,
} from './normalize';
import {
  buildDiscoveryQueries,
  researchCompanies,
  runDiscovery,
  toResearchNotes,
  type DiscoveryCounts,
  type DiscoveryWriter,
} from './pipeline';
import { SearchError, SerperSearchProvider, UnconfiguredSearchProvider } from './search';
import {
  NO_PAGES,
  simulatedResult,
  TestOnlyPageFetcher,
  TestOnlySimulatedSearchProvider,
} from './testing';

const ID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const NOW = '2026-12-26T12:00:00.000Z';

function campaign(over: Partial<CampaignView> = {}): CampaignView {
  return {
    id: ID(1),
    name: 'Frontend',
    targetRole: 'Frontend Developer',
    targetIndustry: null,
    targetLocation: 'Lagos, Nigeria',
    workArrangements: ['remote', 'hybrid'],
    employmentTypes: ['full_time'],
    experienceLevel: 'mid',
    salary: { min: 500000, max: null, currency: 'NGN', period: 'month' },
    targetCompanies: ['Paystack'],
    excludedCompanies: ['BadCorp'],
    excludedIndustries: ['Gambling'],
    requiredSkills: ['React', 'TypeScript'],
    preferredSkills: ['Next.js'],
    instructions: null,
    status: 'active',
    statusChangedAt: NOW,
    archivedAt: null,
    executionSettings: { discoveryFrequency: 'manual' },
    automation: {
      mode: 'approval_required',
      dailyCap: null,
      allowedActions: [],
      allowedDestinations: [],
      setBy: null,
      setAt: null,
    },
    createdBy: null,
    createdAt: NOW,
    updatedAt: NOW,
    cvs: [],
    primaryCv: {
      cvId: ID(5),
      title: 'Main CV',
      isPrimary: true,
      currentVersion: null,
    },
    progress: { opportunitiesDiscovered: 0, applicationsPrepared: null, lastExecutionAt: null },
    counts: { context: 0, facts: 0 },
    permissions: campaignPermissions('owner', { status: 'active', createdBy: null }, ID(99)),
    ...over,
  };
}

function fact(
  n: number,
  category: FactView['category'],
  value: Record<string, unknown>,
  over: Partial<FactView> = {},
): FactView {
  return {
    id: ID(100 + n),
    category,
    value,
    label: factLabel(category, value),
    source: 'cv',
    sourceLabel: null,
    sourceCvVersionId: null,
    sourcePortfolioSourceId: null,
    scope: 'professional_identity',
    campaignId: null,
    verificationStatus: 'user_verified',
    confidence: null,
    evidence: null,
    originalValue: null,
    rejected: false,
    reviewedAt: null,
    createdAt: NOW,
    updatedAt: NOW,
    ...over,
  };
}

const bundle = (c: Partial<CampaignView> = {}, facts: FactView[] = []): CampaignContextBundle => ({
  campaign: campaign(c),
  context: [],
  campaignFacts: [],
  identityFacts: facts,
  portfolioProjects: [],
});

const skills = [
  fact(1, 'skill', { name: 'React' }),
  fact(2, 'skill', { name: 'TypeScript' }),
  fact(3, 'skill', { name: 'Docker' }, { verificationStatus: 'ai_extracted_unverified' }),
];

describe('Serper search adapter (simulated responses)', () => {
  const ok = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

  it('is honestly not configured without a key and never serialises the key', async () => {
    const none = new SerperSearchProvider({
      apiKey: undefined,
      apiUrl: 'https://google.serper.dev',
    });
    expect(none.isConfigured()).toBe(false);
    await expect(none.search('x')).rejects.toMatchObject({ reason: 'search_not_configured' });
    await expect(new UnconfiguredSearchProvider().search()).rejects.toBeInstanceOf(SearchError);
    const keyed = new SerperSearchProvider({ apiKey: 'secret-key-123', apiUrl: 'https://x.dev' });
    expect(JSON.stringify(keyed)).not.toContain('secret-key-123');
  });

  it('sends the query with the key in a header and maps organic results', async () => {
    let seen: { url: string; init: RequestInit } | null = null;
    const fetchedAt = new Date('2026-12-26T10:00:00Z');
    const p = new SerperSearchProvider({
      apiKey: 'secret-key-123',
      apiUrl: 'https://google.serper.dev/',
      now: () => fetchedAt,
      fetch: async (url, init) => {
        seen = { url, init };
        return ok({
          organic: [
            {
              title: ' Dev  at Acme ',
              link: 'https://jobs.acme.com/1',
              snippet: 'Remote',
              position: 1,
            },
            { title: 'no link' },
            { link: 'https://x.com/no-title' },
          ],
        });
      },
    });
    const res = await p.search('frontend developer job', { num: 50, country: 'NG' });
    expect(seen!.url).toBe('https://google.serper.dev/search');
    expect((seen!.init.headers as Record<string, string>)['x-api-key']).toBe('secret-key-123');
    expect(JSON.parse(seen!.init.body as string)).toEqual({
      q: 'frontend developer job',
      num: 20,
      gl: 'ng',
    });
    expect(res).toEqual({
      fetchedAt,
      results: [
        {
          title: 'Dev at Acme',
          url: 'https://jobs.acme.com/1',
          snippet: 'Remote',
          date: null,
          position: 1,
        },
      ],
    });
  });

  it('maps rate limits, errors, bad JSON and network failures to stable reasons', async () => {
    const make = (fetch: (u: string, i: RequestInit) => Promise<Response>) =>
      new SerperSearchProvider({ apiKey: 'secret-key-123', apiUrl: 'https://s.dev', fetch });
    await expect(make(async () => ok({}, 429)).search('q')).rejects.toMatchObject({
      reason: 'search_rate_limited',
    });
    await expect(make(async () => ok({}, 500)).search('q')).rejects.toMatchObject({
      reason: 'search_failed',
    });
    await expect(make(async () => new Response('not json')).search('q')).rejects.toMatchObject({
      reason: 'search_failed',
    });
    await expect(
      make(async () => {
        throw new Error('ECONNRESET');
      }).search('q'),
    ).rejects.toMatchObject({ reason: 'search_failed' });
    expect((await make(async () => ok({})).search('q')).results).toEqual([]);
  });
});

describe('normalisation', () => {
  it('canonicalises URLs (tracking stripped) and refuses unsafe ones', () => {
    const a = canonicalUrl('https://www.Jobs.Acme.com/role/1/?utm_source=x&b=2&a=1#apply');
    expect(a).toEqual({
      url: 'https://www.jobs.acme.com/role/1/?a=1&b=2',
      host: 'www.jobs.acme.com',
      urlKey: 'jobs.acme.com/role/1?a=1&b=2',
    });
    expect(canonicalUrl('https://jobs.acme.com/role/1').urlKey).toBe('jobs.acme.com/role/1');
    for (const bad of [
      'http://127.0.0.1/job',
      'http://localhost/job',
      'ftp://x.com/a',
      'https://user:pw@x.com/a',
      'https://x.com:8443/a',
      'http://metadata.google.internal/',
    ]) {
      expect(() => canonicalUrl(bad), bad).toThrow();
    }
  });

  it('tells single listings from search and category pages', () => {
    expect(isLikelyListing('Frontend Developer at Acme', 'https://jobs.acme.com/123')).toBe(true);
    expect(isLikelyListing('1,234 Frontend Developer jobs in Lagos', 'https://x.com/a/b')).toBe(
      false,
    );
    expect(isLikelyListing('Frontend jobs in Lagos (120 new)', 'https://x.com/a/b')).toBe(false);
    expect(
      isLikelyListing('Frontend Developer Jobs, Employment | Indeed', 'https://indeed.com/q-x'),
    ).toBe(false);
    expect(isLikelyListing('Careers', 'https://acme.com/careers')).toBe(false);
    expect(isLikelyListing('Frontend', 'https://board.com/jobs?q=frontend')).toBe(false);
    expect(isLikelyListing('Frontend', 'https://board.com/jobs/view/123?q=frontend')).toBe(true);
  });

  it('reads role, company and location only from what the title says', () => {
    expect(
      parseListingTitle('Paystack hiring Frontend Engineer in Lagos, Nigeria | LinkedIn'),
    ).toEqual({
      company: 'Paystack',
      title: 'Frontend Engineer',
      location: 'Lagos, Nigeria',
    });
    expect(parseListingTitle('Frontend Developer at Acme Ltd - Indeed')).toEqual({
      title: 'Frontend Developer',
      company: 'Acme Ltd',
      location: null,
    });
    expect(parseListingTitle('Frontend Developer - Acme - Abuja')).toEqual({
      title: 'Frontend Developer',
      company: 'Acme',
      location: 'Abuja',
    });
    expect(parseListingTitle('Frontend Developer - Remote')).toEqual({
      title: 'Frontend Developer',
      company: null,
      location: null,
    });
    expect(parseListingTitle('Frontend Developer')).toEqual({
      title: 'Frontend Developer',
      company: null,
      location: null,
    });
  });

  it('detects stated arrangement, type, pay, deadline and skills; null when silent', () => {
    expect(detectWorkArrangement('This is a hybrid role')).toBe('hybrid');
    expect(detectWorkArrangement('Fully remote team')).toBe('remote');
    expect(detectWorkArrangement('On-site in Lagos')).toBe('onsite');
    expect(detectWorkArrangement('Great team')).toBeNull();
    expect(detectEmploymentType('Contract, 6 months')).toBe('contract');
    expect(detectEmploymentType('Full-time permanent')).toBe('full_time');
    expect(detectEmploymentType('Summer internship')).toBe('internship');
    expect(detectEmploymentType('Nice role')).toBeNull();
    expect(detectSalary('Pay: ₦400,000 - ₦600,000 per month, plus HMO')).toBe(
      '₦400,000 - ₦600,000 per month',
    );
    expect(detectSalary('USD 80k a year')).toBe('USD 80k a year');
    expect(detectSalary('Competitive salary')).toBeNull();
    expect(detectDeadline('Application deadline: 31 January 2027.')).toBe('2027-01-31');
    expect(detectDeadline('Apply by Jan 15th, 2027')).toBe('2027-01-15');
    expect(detectDeadline('Apply today')).toBeNull();
    expect(
      extractSkills('We use React, TypeScript and C++ (not Java).', ['react', 'Java', 'C++', 'Go']),
    ).toEqual(['react', 'Java', 'C++']);
    expect(extractSkills('JavaScript only', ['Java'])).toEqual([]);
  });

  it('builds duplicate fingerprints from title and company only when both are known', () => {
    expect(companyKey('Acme Ltd.')).toBe('acme');
    expect(companyKey('Acme Limited')).toBe('acme');
    expect(listingFingerprint('Frontend Developer', 'Acme Ltd')).toBe(
      listingFingerprint('frontend  developer!', 'ACME'),
    );
    expect(listingFingerprint('Frontend Developer', null)).toBeNull();
  });

  it('normalises a search result without a page as unverified, never inventing fields', () => {
    const r = normalizeListing({
      source: simulatedResult({ url: 'https://jobs.acme.com/1?utm_medium=x' }),
      page: null,
      pageNote: 'page_fetch_not_configured',
      provider: 'serper',
      searchQuery: 'q',
      fetchedAt: new Date(NOW),
      skillVocabulary: ['React', 'TypeScript', 'Vue'],
      targetLocation: 'Lagos',
    });
    expect(r).toEqual({
      ok: true,
      listing: expect.objectContaining({
        title: 'Frontend Developer',
        company: 'Acme',
        location: null,
        workArrangement: 'remote',
        employmentType: 'full_time',
        salaryText: null,
        deadline: null,
        requiredSkills: ['React', 'TypeScript'],
        sourceUrl: 'https://jobs.acme.com/1',
        retrievedVia: 'search_result',
        verification: 'unverified',
        verificationNote: 'page_fetch_not_configured',
        fetchedAt: NOW,
        urlKey: 'jobs.acme.com/1',
      }),
    });
    expect(
      normalizeListing({
        source: simulatedResult({ url: 'http://10.0.0.1/1' }),
        page: null,
        pageNote: null,
        provider: 'serper',
        searchQuery: null,
        fetchedAt: new Date(NOW),
        skillVocabulary: [],
        targetLocation: null,
      }),
    ).toEqual({ ok: false, reason: 'url_not_allowed' });
  });
});

describe('matching (rule-based, explainable)', () => {
  const opp = (over: Partial<Parameters<typeof scoreOpportunity>[0]> = {}) => ({
    title: 'Frontend Developer',
    company: 'Acme',
    description: 'React, TypeScript and Next.js. Remote. Full-time.',
    location: null,
    workArrangement: 'remote' as const,
    employmentType: 'full_time' as const,
    salaryText: '₦700,000 per month',
    requiredSkills: ['React', 'TypeScript', 'GraphQL'],
    verification: 'verified' as const,
    ...over,
  });

  it('uses only confirmed evidence (never unverified suggestions)', () => {
    const p = buildMatchProfile(bundle({}, skills));
    expect(p.evidenceSkills).toEqual(['React', 'TypeScript']);
    expect(p.primaryCvTitle).toBe('Main CV');
    expect(p.verifiedFactCount).toBe(2);
  });

  it('explains why, what is satisfied, what is missing and weaknesses', () => {
    const r = scoreOpportunity(opp(), buildMatchProfile(bundle({}, skills)));
    expect(r.method).toBe('rules');
    expect(r.score).toBeGreaterThanOrEqual(80);
    expect(r.explanation).toMatchObject({
      label: 'Rule-based estimate',
      recommendation: 'pursue',
      confidence: 'medium',
      satisfied: ['React', 'TypeScript'],
      missing: ['GraphQL'],
      basis: { primaryCv: 'Main CV', verifiedFacts: 2 },
    });
    expect(r.explanation.matches.join(' ')).toMatch(/target role/);
    expect(r.explanation.weaknesses.join(' ')).toMatch(/GraphQL/);
    expect(r.explanation.disclaimer).toMatch(/not a guarantee/);
  });

  it('leaves unstated criteria out of the score and says they are unknown', () => {
    const r = scoreOpportunity(
      opp({ workArrangement: null, employmentType: null, salaryText: null, requiredSkills: [] }),
      buildMatchProfile(bundle({}, skills)),
    );
    expect(r.explanation.unknown).toEqual([
      'The listing does not name skills that could be compared.',
      'Location or work arrangement is not stated.',
      'Employment type is not stated.',
      'Pay is not stated.',
    ]);
    expect(r.explanation.confidence).toBe('low');
  });

  it('flags mismatches, excluded companies/industries and unverified listings', () => {
    const p = buildMatchProfile(bundle({}, skills));
    const onsite = scoreOpportunity(
      opp({
        workArrangement: 'onsite',
        employmentType: 'contract',
        salaryText: '₦100,000 per month',
      }),
      p,
    );
    expect(onsite.explanation.weaknesses.join(' ')).toMatch(/Onsite work.*prefers/);
    expect(onsite.explanation.weaknesses.join(' ')).toMatch(/below your minimum/);
    const excluded = scoreOpportunity(opp({ company: 'BadCorp Ltd' }), p);
    expect(excluded.score).toBe(0);
    expect(excluded.explanation.recommendation).toBe('skip');
    const gambling = scoreOpportunity(opp({ description: 'A gambling platform. React.' }), p);
    expect(gambling.explanation.recommendation).toBe('skip');
    const unverified = scoreOpportunity(opp({ verification: 'unverified' }), p);
    expect(unverified.explanation.weaknesses.join(' ')).toMatch(/search result only/);
    expect(unverified.explanation.confidence).toBe('low');
    const target = scoreOpportunity(opp({ company: 'Paystack' }), p);
    expect(target.explanation.matches.join(' ')).toMatch(/target companies/);
  });

  it('parses stated pay only with a currency', () => {
    expect(parseSalary('₦400k - ₦600k a month')).toEqual({ currency: 'NGN', max: 600000 });
    expect(parseSalary('USD 90,000')).toEqual({ currency: 'USD', max: 90000 });
    expect(parseSalary('Competitive')).toBeNull();
  });
});

class MemoryWriter implements DiscoveryWriter {
  runs: {
    id: string;
    provider: string;
    queries: string[];
    status?: string;
    counts?: DiscoveryCounts;
    reason?: string | null;
  }[] = [];
  stored = new Map<string, NormalizedListing & { id: string }>();
  matches = new Map<string, MatchResult>();
  async begin(provider: string, queries: string[]) {
    const id = `run-${this.runs.length + 1}`;
    this.runs.push({ id, provider, queries });
    return id;
  }
  async record(_runId: string, l: NormalizedListing) {
    for (const s of this.stored.values()) {
      if (s.urlKey === l.urlKey || (l.fingerprint && s.fingerprint === l.fingerprint)) {
        return { status: 'duplicate' as const, id: s.id };
      }
    }
    const id = `opp-${this.stored.size + 1}`;
    this.stored.set(id, { ...l, id });
    return { status: 'new' as const, id };
  }
  async match(id: string, r: MatchResult) {
    this.matches.set(id, r);
  }
  async finish(runId: string, status: string, counts: DiscoveryCounts, reason: string | null) {
    Object.assign(
      this.runs.find((r) => r.id === runId)!,
      { status, counts, reason },
    );
  }
}

describe('discovery pipeline (simulated search)', () => {
  it('builds at most three queries from the campaign target', () => {
    expect(buildDiscoveryQueries(campaign())).toEqual([
      'Frontend Developer job Lagos, Nigeria',
      'Frontend Developer full time vacancy apply Lagos, Nigeria',
      'Frontend Developer careers "Paystack"',
    ]);
    expect(
      buildDiscoveryQueries(
        campaign({ workArrangements: ['remote'], targetCompanies: [], employmentTypes: [] }),
      ),
    ).toEqual([
      'Frontend Developer job remote',
      'Frontend Developer vacancy apply remote',
      'hiring Frontend Developer remote',
    ]);
  });

  it('records a not-configured run honestly and invents nothing', async () => {
    const writer = new MemoryWriter();
    const out = await runDiscovery(bundle(), {
      search: new UnconfiguredSearchProvider(),
      pages: NO_PAGES,
      writer,
    });
    expect(out.status).toBe('not_configured');
    expect(writer.runs[0]).toMatchObject({
      provider: 'none',
      status: 'not_configured',
      reason: 'search_not_configured',
    });
    expect(writer.stored.size).toBe(0);
  });

  it('stores real results, detects duplicates, sets aside invalid and excluded ones', async () => {
    const search = new TestOnlySimulatedSearchProvider((q) =>
      q.includes('vacancy')
        ? []
        : q.includes('careers')
          ? [
              // Same role/company at another URL → duplicate by fingerprint.
              simulatedResult({ url: 'https://boards.example.org/acme/frontend-developer-77' }),
            ]
          : [
              simulatedResult({ url: 'https://jobs.acme.com/1' }),
              simulatedResult({ url: 'https://jobs.acme.com/1?utm_source=serper' }),
              simulatedResult({
                url: 'https://boards.net/gone/2',
                title: 'Frontend Developer at Gone',
              }),
              simulatedResult({
                url: 'https://boards.net/robots/3',
                title: 'Frontend Developer at Robo',
              }),
              simulatedResult({
                url: 'https://www.indeed.com/q-frontend-jobs',
                title: '1,200 Frontend Developer jobs in Lagos',
              }),
              simulatedResult({
                url: 'http://192.168.1.1/job',
                title: 'Frontend Developer at Lan',
              }),
              simulatedResult({
                url: 'https://badcorp.com/jobs/9',
                title: 'Frontend Developer at BadCorp',
              }),
            ],
    );
    const pages = new TestOnlyPageFetcher({
      'https://jobs.acme.com/1': {
        finalUrl: 'https://jobs.acme.com/1',
        title: 'Frontend Developer at Acme',
        text: 'Hybrid role in Lagos. Full-time. Salary ₦700,000 per month. React, TypeScript, GraphQL. Deadline: 31 January 2027.',
      },
      'https://boards.net/gone/2': 'page_not_found',
      'https://boards.net/robots/3': 'blocked_by_robots',
    });
    const writer = new MemoryWriter();
    const out = await runDiscovery(bundle({}, skills), {
      search,
      pages,
      writer,
      limits: { hostGapMs: 0 },
    });
    expect(out.status).toBe('completed');
    expect(out.counts).toMatchObject({ new: 2, duplicates: 2, invalid: 3, excluded: 1 });
    expect(out.counts.invalidReasons).toEqual({
      url_not_allowed: 1,
      page_not_found: 1,
      not_a_listing: 1,
    });
    const acme = [...writer.stored.values()].find((s) => s.company === 'Acme')!;
    expect(acme).toMatchObject({
      verification: 'verified',
      retrievedVia: 'listing_page',
      workArrangement: 'hybrid',
      location: 'Lagos',
      salaryText: '₦700,000 per month',
      deadline: '2027-01-31',
      sourceUrl: 'https://jobs.acme.com/1',
    });
    const robo = [...writer.stored.values()].find((s) => s.company === 'Robo')!;
    expect(robo).toMatchObject({
      verification: 'unverified',
      verificationNote: 'blocked_by_robots',
    });
    expect(writer.matches.size).toBe(2);
    expect(out.top.map((t) => t.company).sort()).toEqual(['Acme', 'Robo']);
    expect(out.top[0]!.score).toBeGreaterThanOrEqual(out.top[1]!.score);
    // Robots-disallowed and gone pages were asked for; the unsafe and listing-page URLs never were.
    expect(pages.fetched).not.toContain('http://192.168.1.1/job');
    expect(pages.fetched).not.toContain('https://www.indeed.com/q-frontend-jobs');
  });

  it('fails the run (stores nothing) when every query fails', async () => {
    const writer = new MemoryWriter();
    const out = await runDiscovery(bundle(), {
      search: new TestOnlySimulatedSearchProvider(() => new SearchError('search_rate_limited')),
      pages: NO_PAGES,
      writer,
    });
    expect(out).toMatchObject({ status: 'failed', reason: 'search_rate_limited' });
    expect(writer.runs[0]!.status).toBe('failed');
  });

  it('waits between requests to the same host', async () => {
    const waits: number[] = [];
    let clock = 0;
    const search = new TestOnlySimulatedSearchProvider(() => [
      simulatedResult({ url: 'https://jobs.acme.com/a', title: 'Frontend Developer at A' }),
      simulatedResult({ url: 'https://jobs.acme.com/b', title: 'Frontend Developer at B' }),
    ]);
    await runDiscovery(bundle(), {
      search,
      pages: new TestOnlyPageFetcher({}),
      writer: new MemoryWriter(),
      limits: { queries: 1, hostGapMs: 1000 },
      now: () => clock,
      sleep: async (ms) => {
        waits.push(ms);
        clock += ms;
      },
    });
    expect(waits).toEqual([1000]);
  });
});

describe('company research', () => {
  it('keeps safe, unique source links and skips recently researched companies', async () => {
    expect(
      toResearchNotes(
        [
          simulatedResult({ url: 'https://acme.com/about', title: 'About Acme' }),
          simulatedResult({ url: 'https://acme.com/about?utm_source=x', title: 'dup' }),
          simulatedResult({ url: 'http://127.0.0.1/', title: 'bad' }),
        ],
        5,
      ).map((n) => n.url),
    ).toEqual(['https://acme.com/about']);

    const saved: string[] = [];
    const out = await researchCompanies(
      ['Acme Ltd', 'Acme', 'Paystack', 'Old Co'],
      new Set(['old']),
      {
        search: new TestOnlySimulatedSearchProvider((q) => [
          simulatedResult({ url: `https://news.example.com/${encodeURIComponent(q)}`, title: q }),
        ]),
        writer: { save: async (c) => void saved.push(c.key) },
      },
    );
    expect(saved).toEqual(['acme', 'paystack']);
    expect(out).toMatchObject({ status: 'completed', skipped: 1 });
    expect(
      await researchCompanies(['Acme'], new Set(), {
        search: new UnconfiguredSearchProvider(),
        writer: { save: async () => {} },
      }),
    ).toMatchObject({ status: 'not_configured' });
  });
});

describe('errors', () => {
  it('maps database reasons to typed errors', () => {
    expect(
      fromOpportunityDbError({ code: 'ZA429', message: 'discovery_rate_limited' }),
    ).toMatchObject({
      code: 'RATE_LIMITED',
    });
    expect(
      fromOpportunityDbError({ code: 'ZA409', message: 'discovery_in_progress' }),
    ).toMatchObject({
      code: 'CONFLICT',
    });
    expect(fromOpportunityDbError({ code: 'ZA404', message: 'campaign_not_found' })).toMatchObject({
      code: 'NOT_FOUND',
    });
    expect(fromOpportunityDbError(new Error('x'))).toBeNull();
  });
});
