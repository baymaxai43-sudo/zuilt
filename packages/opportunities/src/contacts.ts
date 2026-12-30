import type { NormalizedListing } from './normalize';
import { canonicalUrl, listingFingerprint } from './normalize';
import type { PlaceResult } from './search';

/**
 * Phase 4 (find and email): what kind of target a listing is, the public contact email a
 * company shows on its own pages, and local businesses as targets. Nothing is guessed: an
 * email is used only when it appears on a page ZUILT opened (or in the listing text), and
 * addresses that are not meant for people (no-reply, examples, image file names) are dropped.
 */

export const TARGET_KINDS = ['job', 'gig', 'business'] as const;
export type TargetKind = (typeof TARGET_KINDS)[number];

export const TARGET_KIND_COPY: Record<TargetKind, { one: string; many: string }> = {
  job: { one: 'role', many: 'roles' },
  gig: { one: 'gig', many: 'gigs' },
  business: { one: 'local business', many: 'local businesses' },
};

/** A job listing is a gig when it is freelance/contract/temporary work or says so. */
export function listingKind(l: Pick<NormalizedListing, 'employmentType' | 'title'>): TargetKind {
  if (l.employmentType === 'freelance' || l.employmentType === 'contract') return 'gig';
  if (/\b(gig|freelance|freelancer|contract|project[- ]based)\b/i.test(l.title)) return 'gig';
  return 'job';
}

const EMAIL_RE = /[a-z0-9._%+-]{1,64}@[a-z0-9.-]{1,190}\.[a-z]{2,24}/gi;
const BAD_LOCAL =
  /^(no-?reply|do-?not-?reply|donotreply|mailer-daemon|postmaster|abuse|webmaster|privacy|security|legal|dpo|unsubscribe|bounce|example|test|user|name|email|your(name|email)?)$/i;
const BAD_DOMAIN =
  /(^|\.)(example\.(com|org|net)|domain\.com|email\.com|sentry\.io|wixpress\.com|sentry-next\.wixpress\.com|godaddy\.com|schema\.org|w3\.org)$/i;
const FILE_TLD = /\.(png|jpe?g|gif|webp|svg|css|js|ico|pdf)$/i;
/** Preferred mailboxes for a job seeker, best first. */
const PREFERRED = [
  /^(careers?|jobs?|recruit(ing|ment)?|talent|hiring|hr|people|join(us)?|work(withus)?)$/i,
  /^(hello|hi|info|contact|enquir(y|ies)|inquir(y|ies)|team|office|admin|general)$/i,
];

const hostOf = (raw: string | null | undefined): string | null => {
  if (!raw) return null;
  try {
    return new URL(raw).hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return null;
  }
};

/** The registrable-ish part of a host ("careers.acme.co.uk" → "acme.co.uk"; good enough to compare). */
export function siteKey(host: string): string {
  const parts = host
    .toLowerCase()
    .replace(/^www\./, '')
    .split('.');
  const sld = parts.at(-2) ?? '';
  const twoPart = parts.length >= 3 && sld.length <= 3 && /^(co|com|org|net|gov|edu|ac)$/.test(sld);
  return parts.slice(twoPart ? -3 : -2).join('.');
}

/** Every plausible public email address in a text, lower-cased, unique, in order of appearance. */
export function extractEmails(text: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  // Common obfuscations: "name [at] site [dot] com".
  const plain = text
    .replace(/\s*\[\s*at\s*\]\s*|\s+\(at\)\s+/gi, '@')
    .replace(/\s*\[\s*dot\s*\]\s*|\s+\(dot\)\s+/gi, '.');
  for (const m of plain.matchAll(EMAIL_RE)) {
    const email = m[0]
      .toLowerCase()
      .replace(/^[._%+-]+/, '')
      .replace(/[.]+$/, '');
    const [local, domain] = email.split('@') as [string, string];
    if (
      !local ||
      !domain ||
      FILE_TLD.test(email) ||
      BAD_LOCAL.test(local) ||
      BAD_DOMAIN.test(domain)
    ) {
      continue;
    }
    if (/\d{5,}/.test(local) || local.length > 40) continue; // tracking ids, hashes
    if (!seen.has(email)) {
      seen.add(email);
      out.push(email);
    }
  }
  return out;
}

/**
 * The best contact email for a company from the emails found on its pages: same site as the
 * company's website when known; career mailboxes first, then general ones, then any other.
 */
export function pickContactEmail(emails: string[], website: string | null): string | null {
  const host = hostOf(website);
  const site = host ? siteKey(host) : null;
  const candidates = site
    ? emails.filter((e) => siteKey(e.split('@')[1]!) === site)
    : emails.filter((e) => !/@(gmail|yahoo|hotmail|outlook|icloud|aol)\./.test(e));
  for (const pref of PREFERRED) {
    const hit = candidates.find((e) => pref.test(e.split('@')[0]!));
    if (hit) return hit;
  }
  return candidates[0] ?? null;
}

/** A page on the same site where contact details usually are ("/contact"). */
export function contactPageUrl(website: string): string | null {
  try {
    const u = new URL(website);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
    return `${u.origin}/contact`;
  } catch {
    return null;
  }
}

/** A local business as a target (outreach for an open application), or null without a usable website. */
export function normalizeBusiness(
  place: PlaceResult,
  input: { targetRole: string; provider: string; searchQuery: string; fetchedAt: Date },
): NormalizedListing | null {
  if (!place.website) return null;
  let canonical;
  try {
    canonical = canonicalUrl(place.website);
  } catch {
    return null;
  }
  const name = place.title.trim().slice(0, 200);
  if (name.replace(/[^\p{L}]/gu, '').length < 2) return null;
  const title = `${input.targetRole.trim()} (open application)`.slice(0, 300);
  const description = [place.category, place.address].filter(Boolean).join(' · ') || null;
  return {
    title,
    company: name,
    description,
    location: place.address,
    workArrangement: null,
    employmentType: null,
    salaryText: null,
    requiredSkills: [],
    deadline: null,
    applicationUrl: canonical.url,
    sourceUrl: canonical.url,
    sourceHost: canonical.host,
    provider: input.provider,
    searchQuery: input.searchQuery.slice(0, 300),
    retrievedVia: 'search_result',
    verification: 'unverified',
    verificationNote: 'business_directory',
    fetchedAt: input.fetchedAt.toISOString(),
    urlKey: canonical.urlKey,
    fingerprint: listingFingerprint(`business ${name}`, name),
  };
}

/** What to look for in a places search: the industry when given, else a sector the role works in. */
export function placesQuery(role: string, industry: string | null): string {
  if (industry?.trim()) return `${industry.trim()} companies`.slice(0, 200);
  const r = role.toLowerCase();
  if (
    /(developer|engineer|software|frontend|front-end|backend|back-end|full.?stack|devops|react|node|python|java|mobile|\bit\b|data|qa|cloud)/.test(
      r,
    )
  ) {
    return 'software companies';
  }
  if (/(design|ux|ui\b|graphic|brand)/.test(r)) return 'design agencies';
  if (/(market|seo|content|social media|copywrit)/.test(r)) return 'marketing agencies';
  if (/(account|finance|audit|tax|bookkeep)/.test(r)) return 'accounting firms';
  if (/(law|legal|paralegal)/.test(r)) return 'law firms';
  if (/(nurse|doctor|pharmac|clinic|health)/.test(r)) return 'hospitals and clinics';
  if (/(teach|tutor|lectur)/.test(r)) return 'schools';
  return `${role.trim()} companies`.slice(0, 200);
}

/** Where the member is, from their CV/profile: contact location, then preferred location, then current job. */
export function cvLocation(
  facts: { category: string; value: Record<string, unknown>; rejected: boolean }[],
): string | null {
  const live = facts.filter((f) => !f.rejected);
  const text = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, 200) : null);
  for (const f of live) {
    if (f.category === 'contact' && f.value.kind === 'location') {
      const t = text(f.value.value);
      if (t) return t;
    }
  }
  for (const f of live) {
    if (f.category === 'employment_preference' && f.value.kind === 'location') {
      const t = text(f.value.value);
      if (t) return t;
    }
  }
  for (const f of live) {
    if (f.category === 'experience' && f.value.current === true) {
      const t = text(f.value.location);
      if (t) return t;
    }
  }
  return null;
}
