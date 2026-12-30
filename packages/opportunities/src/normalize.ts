import { normalisePortfolioUrl, UrlNotAllowedError } from '@zuilt/identity';
import type { EmploymentType, WorkArrangement } from '@zuilt/campaigns/model';

/**
 * Normalisation and deduplication keys for discovered listings (spec §8 steps 4–7).
 * Everything here reads only the text the source gave: a field the listing does not
 * state stays null. Nothing is guessed or filled in.
 */

const TRACKING_PARAMS =
  /^(utm_[a-z]+|ref|refid|trk|trackingid|src|source|from|fbclid|gclid|msclkid|mc_cid|mc_eid|_hs[a-z]+|lipi|origin)$/i;

export interface CanonicalUrl {
  /** The URL with tracking parameters and fragment removed. */
  url: string;
  host: string;
  /** Dedupe key: host without www, path without trailing slash, sorted query. */
  urlKey: string;
}

/**
 * Validate a listing URL with the same static SSRF policy as portfolio links (http/https,
 * public host names only, default ports, no credentials) and canonicalise it.
 * Throws UrlNotAllowedError.
 */
export function canonicalUrl(raw: string): CanonicalUrl {
  const { url } = normalisePortfolioUrl(raw);
  const u = new URL(url);
  u.hash = '';
  for (const key of [...u.searchParams.keys()]) {
    if (TRACKING_PARAMS.test(key)) u.searchParams.delete(key);
  }
  u.searchParams.sort();
  const host = u.hostname.toLowerCase();
  const path = u.pathname.replace(/\/+$/, '') || '/';
  const query = u.searchParams.toString();
  return {
    url: u.toString(),
    host,
    urlKey: `${host.replace(/^www\./, '')}${path}${query ? `?${query}` : ''}`.slice(0, 2048),
  };
}

export { UrlNotAllowedError };

const BOARD_NAMES =
  /^(linkedin|indeed(?:\.com)?|glassdoor|jobberman(?: nigeria)?|myjobmag|hotnigerianjobs|ngcareers|greenhouse|lever|workable|wellfound|angellist|remoteok|we work remotely|monster|ziprecruiter|careerbuilder|jobs|careers|bamboohr|smartrecruiters|ashby|otta|builtin|remotive|jobgurus)$/i;

/** Pages that list many jobs (search results, category pages), not one opportunity. */
export function isLikelyListing(title: string, url: string): boolean {
  if (/^\s*\d[\d,.]*\+?\s+.*\b(jobs?|vacancies|openings|roles)\b/i.test(title)) return false;
  if (/\b(jobs?|vacancies|careers)\s+in\s+[^|]+\(\s*\d/i.test(title)) return false;
  if (/\bjobs?,\s*employment\b/i.test(title)) return false;
  if (/\b(top|best|latest)\s+\d*\s*.*\bjobs\b/i.test(title)) return false;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  const path = u.pathname.toLowerCase().replace(/\/+$/, '');
  if (path === '' || /^\/(jobs|search|careers|vacancies|job-search|q-[^/]*)$/.test(path))
    return false;
  if (/\/(search|jobs\/search)$/.test(path)) return false;
  if (['q', 'keywords', 'query', 'search'].some((k) => u.searchParams.has(k)) && !/\d/.test(path))
    return false;
  return true;
}

export interface ParsedTitle {
  title: string;
  company: string | null;
  location: string | null;
}

const clean = (s: string) => s.replace(/\s+/g, ' ').trim();

/**
 * Read role, company and (when stated) location from a listing title, e.g.
 * "Acme hiring Frontend Developer in Lagos | LinkedIn", "Frontend Developer at Acme",
 * "Frontend Developer - Acme - Lagos". Only what the title says.
 */
export function parseListingTitle(raw: string): ParsedTitle {
  let text = clean(raw.split(/\s+\|\s+/)[0] ?? raw);
  const dash = /\s+[-–—]\s+/;
  let parts = text.split(dash).map(clean).filter(Boolean);
  while (parts.length > 1 && BOARD_NAMES.test(parts[parts.length - 1]!)) parts.pop();
  text = parts.join(' - ');

  const hiring = /^(.+?)\s+(?:is\s+)?hiring\s+(?:an?\s+)?(.+?)(?:\s+in\s+(.+))?$/i.exec(text);
  if (hiring) {
    return {
      company: clean(hiring[1]!).slice(0, 200),
      title: clean(hiring[2]!).slice(0, 300),
      location: hiring[3] ? clean(hiring[3]).slice(0, 200) : null,
    };
  }
  parts = text.split(dash).map(clean).filter(Boolean);
  const first = parts[0] ?? text;
  const at = /^(.+?)\s+at\s+(.+)$/i.exec(first);
  if (at) {
    return {
      title: clean(at[1]!).slice(0, 300),
      company: clean(at[2]!).slice(0, 200),
      location: parts[1] ? parts[1].slice(0, 200) : null,
    };
  }
  if (parts.length >= 2) {
    const second = parts[1]!;
    const secondIsPlace = /^(remote|hybrid|on-?site|full[- ]time|part[- ]time|contract)\b/i.test(
      second,
    );
    return {
      title: first.slice(0, 300),
      company: secondIsPlace ? null : second.slice(0, 200),
      location: parts[2] ? parts[2].slice(0, 200) : null,
    };
  }
  return { title: first.slice(0, 300), company: null, location: null };
}

export function detectWorkArrangement(text: string): WorkArrangement | null {
  if (/\bhybrid\b/i.test(text)) return 'hybrid';
  if (/\b(fully\s+)?remote\b/i.test(text) && !/\bnot\s+remote\b/i.test(text)) return 'remote';
  if (/\b(on-?site|in[- ]office|on site)\b/i.test(text)) return 'onsite';
  return null;
}

export function detectEmploymentType(text: string): EmploymentType | null {
  if (/\bintern(ship)?\b/i.test(text)) return 'internship';
  if (/\bfreelance(r)?\b/i.test(text)) return 'freelance';
  if (/\bpart[- ]time\b/i.test(text)) return 'part_time';
  if (/\bcontract(or)?\b/i.test(text)) return 'contract';
  if (/\btemporary\b/i.test(text)) return 'temporary';
  if (/\bfull[- ]time\b|\bpermanent\b/i.test(text)) return 'full_time';
  return null;
}

const CURRENCY = String.raw`(?:[$£€₦]|\b(?:USD|NGN|GBP|EUR|CAD|AUD|KES|ZAR|GHS|INR)\s?)`;
const AMOUNT = String.raw`\d[\d,]*(?:\.\d+)?\s?[kKmM]?`;
const SALARY_RE = new RegExp(
  String.raw`${CURRENCY}\s?${AMOUNT}(?:\s?(?:-|–|to)\s?${CURRENCY}?\s?${AMOUNT})?(?:\s?(?:per|\/|a)\s?(?:year|yr|annum|month|mo|hour|hr|week|day))?`,
  'i',
);

/** The salary text exactly as the listing states it, or null. */
export function detectSalary(text: string): string | null {
  const m = SALARY_RE.exec(text);
  return m ? clean(m[0]).slice(0, 120) : null;
}

const DEADLINE_RE =
  /\b(?:deadline|closing date|apply by|applications? close[sd]?(?: on)?)\s*[:\-–]?\s*([A-Za-z0-9][A-Za-z0-9 ,/.-]{5,30})/i;

/** ISO date (YYYY-MM-DD) of a stated application deadline, or null. */
export function detectDeadline(text: string): string | null {
  const m = DEADLINE_RE.exec(text);
  if (!m) return null;
  const candidate = m[1]!.replace(/(\d)(st|nd|rd|th)\b/gi, '$1').trim();
  for (let end = candidate.length; end >= 6; end--) {
    const t = Date.parse(candidate.slice(0, end));
    if (!Number.isNaN(t)) {
      const d = new Date(t);
      const year = d.getUTCFullYear();
      if (year < 2000 || year > 2100) return null;
      const local = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
      return local.toISOString().slice(0, 10);
    }
  }
  return null;
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Skills from `vocabulary` that the text mentions (word-bounded, case-insensitive). */
export function extractSkills(text: string, vocabulary: readonly string[]): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  for (const skill of vocabulary) {
    const name = skill.trim();
    const key = name.toLowerCase();
    if (!name || seen.has(key)) continue;
    seen.add(key);
    const re = new RegExp(`(^|[^\\p{L}\\p{N}+#.])${escapeRe(name)}(?![\\p{L}\\p{N}+#])`, 'iu');
    if (re.test(text)) found.push(name.slice(0, 100));
    if (found.length >= 40) break;
  }
  return found;
}

/** Common skills recognised in listings in addition to the campaign's and user's own. */
export const COMMON_SKILLS = [
  'JavaScript',
  'TypeScript',
  'Python',
  'Java',
  'Go',
  'Rust',
  'C#',
  'C++',
  'PHP',
  'Ruby',
  'Kotlin',
  'Swift',
  'SQL',
  'PostgreSQL',
  'MySQL',
  'MongoDB',
  'Redis',
  'React',
  'Next.js',
  'Vue',
  'Angular',
  'Node.js',
  'Django',
  'Laravel',
  'Spring',
  'AWS',
  'GCP',
  'Azure',
  'Docker',
  'Kubernetes',
  'Terraform',
  'GraphQL',
  'REST',
  'Git',
  'Figma',
  'Excel',
  'Tailwind',
  'HTML',
  'CSS',
  'Linux',
  'Machine Learning',
  'Data Analysis',
  'Project Management',
  'Customer Service',
  'Sales',
  'Marketing',
  'Accounting',
  'Communication',
] as const;

/** Lower-case words only; used for fingerprints and company keys. */
export function simplify(s: string): string {
  return s
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

const COMPANY_SUFFIX = /\s+(ltd|limited|inc|incorporated|llc|plc|gmbh|co|corp|corporation|sa|bv)$/;

export function companyKey(name: string): string | null {
  let key = simplify(name);
  while (COMPANY_SUFFIX.test(key)) key = key.replace(COMPANY_SUFFIX, '');
  key = key.slice(0, 200).trim();
  return key || null;
}

/** Same role at the same company: a duplicate even when found at another URL. */
export function listingFingerprint(title: string, company: string | null): string | null {
  if (!company) return null;
  const c = companyKey(company);
  const t = simplify(title);
  return c && t ? `${t}|${c}`.slice(0, 600) : null;
}

export interface ListingSource {
  title: string;
  url: string;
  snippet: string;
}

export interface ListingPage {
  finalUrl: string;
  title: string | null;
  text: string;
}

export interface NormalizedListing {
  title: string;
  company: string | null;
  description: string | null;
  location: string | null;
  workArrangement: WorkArrangement | null;
  employmentType: EmploymentType | null;
  salaryText: string | null;
  requiredSkills: string[];
  deadline: string | null;
  applicationUrl: string;
  sourceUrl: string;
  sourceHost: string;
  provider: string;
  searchQuery: string | null;
  retrievedVia: 'search_result' | 'listing_page';
  verification: 'verified' | 'unverified';
  verificationNote: string | null;
  fetchedAt: string;
  urlKey: string;
  fingerprint: string | null;
  /** Phase 4: what kind of target this is (default job), and a public contact email seen on a page. */
  targetKind?: 'job' | 'gig' | 'business';
  contactEmail?: string | null;
  contactSourceUrl?: string | null;
}

export type InvalidReason =
  | 'url_not_allowed'
  | 'not_a_listing'
  | 'missing_title'
  | 'page_not_found'
  | 'page_empty'
  | 'redirect_not_allowed';

export interface NormalizeInput {
  source: ListingSource;
  /** The listing page itself when it was opened; null when only the search result is known. */
  page: ListingPage | null;
  /** Why the page could not be read (robots, not configured …), when page is null. */
  pageNote: string | null;
  provider: string;
  searchQuery: string | null;
  fetchedAt: Date;
  skillVocabulary: readonly string[];
  /** The campaign's target location: recognised when the listing text names it. */
  targetLocation: string | null;
}

export function normalizeListing(
  input: NormalizeInput,
): { ok: true; listing: NormalizedListing } | { ok: false; reason: InvalidReason } {
  let canonical: CanonicalUrl;
  try {
    canonical = canonicalUrl(input.page?.finalUrl ?? input.source.url);
  } catch {
    return { ok: false, reason: 'url_not_allowed' };
  }
  if (!isLikelyListing(input.source.title, canonical.url)) {
    return { ok: false, reason: 'not_a_listing' };
  }
  const parsed = parseListingTitle(input.page?.title || input.source.title);
  if (!parsed.title || parsed.title.replace(/[^\p{L}]/gu, '').length < 2) {
    return { ok: false, reason: 'missing_title' };
  }
  const body = input.page ? input.page.text : input.source.snippet;
  const text = `${input.source.title}\n${body}`;
  let location = parsed.location;
  if (!location && input.targetLocation) {
    const place = input.targetLocation.split(',')[0]!.trim();
    if (place.length >= 2 && new RegExp(`\\b${escapeRe(place)}\\b`, 'i').test(text))
      location = place;
  }
  const description = clean(body).slice(0, 8000) || null;
  return {
    ok: true,
    listing: {
      title: parsed.title,
      company: parsed.company,
      description,
      location,
      workArrangement: detectWorkArrangement(text),
      employmentType: detectEmploymentType(text),
      salaryText: detectSalary(text),
      requiredSkills: extractSkills(text, input.skillVocabulary),
      deadline: detectDeadline(text),
      applicationUrl: canonical.url,
      sourceUrl: canonical.url,
      sourceHost: canonical.host,
      provider: input.provider,
      searchQuery: input.searchQuery ? input.searchQuery.slice(0, 300) : null,
      retrievedVia: input.page ? 'listing_page' : 'search_result',
      verification: input.page ? 'verified' : 'unverified',
      verificationNote: input.page ? null : input.pageNote,
      fetchedAt: input.fetchedAt.toISOString(),
      urlKey: canonical.urlKey,
      fingerprint: listingFingerprint(parsed.title, parsed.company),
    },
  };
}
