import type { CampaignContextBundle } from '@zuilt/campaigns';
import type { EmploymentType, WorkArrangement } from '@zuilt/campaigns/model';
import { optionLabel } from '@zuilt/campaigns/model';
import { simplify } from './normalize';

/**
 * Campaign-based matching (spec §9). This version scores with transparent rules — no AI
 * model is involved — and says so: method `rules`, labelled "Rule-based estimate". The
 * score only counts what the listing actually states; a criterion the listing is
 * silent on is reported as unknown instead of being guessed. Scores are estimates and
 * never presented as guarantees.
 */

export const MATCH_DISCLAIMER =
  'A rule-based estimate from the listing text and your campaign. It is not a guarantee of fit or of an interview.';

export interface MatchProfile {
  targetRole: string;
  targetLocation: string | null;
  workArrangements: WorkArrangement[];
  employmentTypes: EmploymentType[];
  salary: { min: number | null; max: number | null; currency: string } | null;
  targetCompanies: string[];
  excludedCompanies: string[];
  excludedIndustries: string[];
  requiredSkills: string[];
  preferredSkills: string[];
  experienceLevel: string | null;
  /** Skills the user has confirmed (verified or user-provided facts, incl. from CVs). */
  evidenceSkills: string[];
  primaryCvTitle: string | null;
  verifiedFactCount: number;
}

export interface MatchableOpportunity {
  title: string;
  company: string | null;
  description: string | null;
  location: string | null;
  workArrangement: WorkArrangement | null;
  employmentType: EmploymentType | null;
  salaryText: string | null;
  requiredSkills: string[];
  verification: 'verified' | 'unverified';
}

export type Recommendation = 'pursue' | 'consider' | 'skip';

export interface MatchExplanation {
  method: 'rules';
  label: string;
  score: number;
  recommendation: Recommendation;
  confidence: 'low' | 'medium';
  summary: string;
  /** Why it matches. */
  matches: string[];
  /** Listing requirements the user's confirmed information covers. */
  satisfied: string[];
  /** Listing requirements not found in the user's confirmed information. */
  missing: string[];
  weaknesses: string[];
  /** Criteria the listing does not state, left out of the score. */
  unknown: string[];
  basis: { primaryCv: string | null; verifiedFacts: number };
  disclaimer: string;
}

export interface MatchResult {
  score: number;
  method: 'rules';
  explanation: MatchExplanation;
}

export function buildMatchProfile(bundle: CampaignContextBundle): MatchProfile {
  const c = bundle.campaign;
  const facts = [...bundle.identityFacts, ...bundle.campaignFacts.filter((f) => !f.rejected)];
  const evidenceSkills = new Set<string>();
  for (const f of facts) {
    if (f.verificationStatus === 'ai_extracted_unverified') continue;
    if (f.category === 'skill' && typeof f.value.name === 'string')
      evidenceSkills.add(f.value.name);
    if (f.category === 'project' && Array.isArray(f.value.technologies)) {
      for (const t of f.value.technologies) if (typeof t === 'string') evidenceSkills.add(t);
    }
  }
  for (const p of bundle.portfolioProjects) for (const t of p.technologies) evidenceSkills.add(t);
  return {
    targetRole: c.targetRole,
    targetLocation: c.targetLocation,
    workArrangements: c.workArrangements,
    employmentTypes: c.employmentTypes,
    salary: c.salary
      ? { min: c.salary.min, max: c.salary.max, currency: c.salary.currency.toUpperCase() }
      : null,
    targetCompanies: c.targetCompanies,
    excludedCompanies: c.excludedCompanies,
    excludedIndustries: c.excludedIndustries,
    requiredSkills: c.requiredSkills,
    preferredSkills: c.preferredSkills,
    experienceLevel: c.experienceLevel,
    evidenceSkills: [...evidenceSkills],
    primaryCvTitle: c.primaryCv?.title ?? null,
    verifiedFactCount: facts.filter((f) => f.verificationStatus !== 'ai_extracted_unverified')
      .length,
  };
}

const STOP = new Set(['and', 'or', 'the', 'a', 'an', 'of', 'for', 'to', 'in', 'at', 'with']);
const words = (s: string) =>
  simplify(s)
    .split(' ')
    .filter((w) => w.length >= 2 && !STOP.has(w));
const mentions = (text: string, term: string) => {
  const t = simplify(term);
  return t.length > 0 && ` ${simplify(text)} `.includes(` ${t} `);
};

/** True when the company is one the campaign excludes (case- and suffix-insensitive). */
export function isExcludedCompany(company: string | null, excluded: readonly string[]): boolean {
  if (!company) return false;
  const name = simplify(company);
  return excluded.some((e) => {
    const x = simplify(e);
    return x.length > 0 && (name === x || ` ${name} `.includes(` ${x} `));
  });
}

const CURRENCY_CODES: Record<string, string> = { $: 'USD', '£': 'GBP', '€': 'EUR', '₦': 'NGN' };

/** Largest amount and currency stated in a salary text ("₦400k - ₦600k a month"). */
export function parseSalary(text: string): { currency: string; max: number } | null {
  const sym = /([$£€₦])|\b(USD|NGN|GBP|EUR|CAD|AUD|KES|ZAR|GHS|INR)\b/i.exec(text);
  if (!sym) return null;
  const currency = sym[1] ? CURRENCY_CODES[sym[1]]! : sym[2]!.toUpperCase();
  const amounts = [...text.matchAll(/(\d[\d,]*(?:\.\d+)?)\s?([kKmM])?/g)].map((m) => {
    const n = Number(m[1]!.replace(/,/g, ''));
    const mult = m[2] ? (m[2].toLowerCase() === 'k' ? 1e3 : 1e6) : 1;
    return n * mult;
  });
  const max = Math.max(...amounts.filter((n) => Number.isFinite(n)));
  return Number.isFinite(max) && max > 0 ? { currency, max } : null;
}

const LEVEL_WORDS: Record<string, RegExp> = {
  student: /\b(intern|internship|graduate trainee)\b/i,
  entry: /\b(entry[- ]level|graduate|junior|trainee)\b/i,
  junior: /\b(junior|jr|entry[- ]level|associate)\b/i,
  mid: /\b(mid[- ]level|intermediate)\b/i,
  senior: /\b(senior|sr|staff)\b/i,
  lead: /\b(lead|principal|head of|manager)\b/i,
  executive: /\b(director|vp|vice president|chief|cto|ceo|cfo)\b/i,
};

function levelOf(title: string): string | null {
  for (const [level, re] of Object.entries(LEVEL_WORDS)) if (re.test(title)) return level;
  return null;
}

const SENIORITY = ['student', 'entry', 'junior', 'mid', 'senior', 'lead', 'executive'];

export function scoreOpportunity(opp: MatchableOpportunity, profile: MatchProfile): MatchResult {
  const text = [opp.title, opp.company, opp.description, opp.location].filter(Boolean).join('\n');
  let earned = 0;
  let possible = 0;
  const matches: string[] = [];
  const weaknesses: string[] = [];
  const unknown: string[] = [];
  const add = (got: number, of: number) => {
    earned += got;
    possible += of;
  };

  // Role (25): how much of the target role the listing title names.
  const roleWords = words(profile.targetRole);
  if (roleWords.length > 0) {
    const titleWords = new Set(words(opp.title));
    const hit = roleWords.filter((w) => titleWords.has(w)).length;
    add((25 * hit) / roleWords.length, 25);
    if (hit === roleWords.length)
      matches.push(`The title matches your target role “${profile.targetRole}”.`);
    else if (hit > 0)
      matches.push(`The title partly matches your target role “${profile.targetRole}”.`);
    else weaknesses.push(`The title does not mention your target role “${profile.targetRole}”.`);
  }

  // Campaign skills (20 required, 5 preferred): the listing involves what you target.
  if (profile.requiredSkills.length > 0) {
    const hit = profile.requiredSkills.filter((s) => mentions(text, s));
    add((20 * hit.length) / profile.requiredSkills.length, 20);
    if (hit.length) matches.push(`Mentions your campaign’s required skills: ${hit.join(', ')}.`);
    const notHit = profile.requiredSkills.filter((s) => !hit.includes(s));
    if (notHit.length)
      weaknesses.push(`Does not mention these campaign skills: ${notHit.slice(0, 8).join(', ')}.`);
  }
  if (profile.preferredSkills.length > 0) {
    const hit = profile.preferredSkills.filter((s) => mentions(text, s));
    add((5 * hit.length) / profile.preferredSkills.length, 5);
    if (hit.length) matches.push(`Mentions preferred skills: ${hit.join(', ')}.`);
  }

  // Listing requirements vs the user's confirmed evidence (25).
  const evidence = new Set(profile.evidenceSkills.map(simplify));
  const satisfied = opp.requiredSkills.filter((s) => evidence.has(simplify(s)));
  const missing = opp.requiredSkills.filter((s) => !evidence.has(simplify(s)));
  if (opp.requiredSkills.length === 0) {
    unknown.push('The listing does not name skills that could be compared.');
  } else if (evidence.size === 0) {
    unknown.push('Your profile has no confirmed skills to compare with the listing yet.');
  } else {
    add((25 * satisfied.length) / opp.requiredSkills.length, 25);
    if (missing.length)
      weaknesses.push(
        `Not found in your confirmed information: ${missing.slice(0, 8).join(', ')}.`,
      );
  }

  // Location / work arrangement (10).
  if (opp.workArrangement && profile.workArrangements.length > 0) {
    if (profile.workArrangements.includes(opp.workArrangement)) {
      add(10, 10);
      matches.push(`${optionLabel(opp.workArrangement)} work, as your campaign prefers.`);
    } else {
      add(0, 10);
      weaknesses.push(
        `${optionLabel(opp.workArrangement)} work, but your campaign prefers ${profile.workArrangements.map(optionLabel).join(' or ').toLowerCase()}.`,
      );
    }
  } else if (opp.location && profile.targetLocation) {
    const place = profile.targetLocation.split(',')[0]!;
    if (mentions(opp.location, place) || mentions(place, opp.location)) {
      add(10, 10);
      matches.push(`Located in ${opp.location}.`);
    } else {
      add(0, 10);
      weaknesses.push(`Located in ${opp.location}, not ${profile.targetLocation}.`);
    }
  } else {
    unknown.push('Location or work arrangement is not stated.');
  }

  // Employment type (10).
  if (opp.employmentType && profile.employmentTypes.length > 0) {
    if (profile.employmentTypes.includes(opp.employmentType)) {
      add(10, 10);
      matches.push(`${optionLabel(opp.employmentType)}, as your campaign prefers.`);
    } else {
      add(0, 10);
      weaknesses.push(
        `${optionLabel(opp.employmentType)}, which is not one of your preferred types.`,
      );
    }
  } else if (!opp.employmentType) {
    unknown.push('Employment type is not stated.');
  }

  // Salary (5): only when both state an amount in the same currency.
  const salary = opp.salaryText ? parseSalary(opp.salaryText) : null;
  if (salary && profile.salary?.min && salary.currency === profile.salary.currency) {
    if (salary.max >= profile.salary.min) {
      add(5, 5);
      matches.push(`Stated pay (${opp.salaryText}) reaches your minimum.`);
    } else {
      add(0, 5);
      weaknesses.push(`Stated pay (${opp.salaryText}) is below your minimum.`);
    }
  } else if (!opp.salaryText) {
    unknown.push('Pay is not stated.');
  }

  // Experience level: reported, not scored.
  const level = levelOf(opp.title);
  if (level && profile.experienceLevel && level !== profile.experienceLevel) {
    const gap = Math.abs(SENIORITY.indexOf(level) - SENIORITY.indexOf(profile.experienceLevel));
    if (gap >= 2)
      weaknesses.push(
        `The title suggests a ${level} role; your campaign targets ${profile.experienceLevel}.`,
      );
  }

  let score = possible > 0 ? Math.round((100 * earned) / possible) : 0;
  if (opp.company && profile.targetCompanies.some((t) => mentions(opp.company!, t))) {
    score = Math.min(100, score + 5);
    matches.push(`${opp.company} is one of your target companies.`);
  }
  const excludedIndustries = profile.excludedIndustries.filter((i) => mentions(text, i));
  if (excludedIndustries.length) {
    weaknesses.push(`Mentions an industry you excluded: ${excludedIndustries.join(', ')}.`);
  }
  const excludedCompany = isExcludedCompany(opp.company, profile.excludedCompanies);
  if (excludedCompany) {
    score = 0;
    weaknesses.push(`${opp.company} is on your excluded companies list.`);
  }
  if (opp.verification === 'unverified') {
    weaknesses.push(
      'The listing page itself was not opened; this is based on the search result only.',
    );
  }

  const blocked = excludedCompany || excludedIndustries.length > 0;
  const recommendation: Recommendation =
    blocked || score < 45 ? 'skip' : score >= 70 ? 'pursue' : 'consider';
  const confidence = possible >= 70 && opp.verification === 'verified' ? 'medium' : 'low';
  const summary =
    recommendation === 'pursue'
      ? `Looks worth pursuing (${score}/100).`
      : recommendation === 'consider'
        ? `Worth a closer look (${score}/100).`
        : `Probably not a good fit (${score}/100).`;
  const cap = (list: string[]) => list.slice(0, 12).map((s) => s.slice(0, 300));
  return {
    score,
    method: 'rules',
    explanation: {
      method: 'rules',
      label: 'Rule-based estimate',
      score,
      recommendation,
      confidence,
      summary,
      matches: cap(matches),
      satisfied: satisfied.slice(0, 40),
      missing: missing.slice(0, 40),
      weaknesses: cap(weaknesses),
      unknown: cap(unknown),
      basis: { primaryCv: profile.primaryCvTitle, verifiedFacts: profile.verifiedFactCount },
      disclaimer: MATCH_DISCLAIMER,
    },
  };
}
