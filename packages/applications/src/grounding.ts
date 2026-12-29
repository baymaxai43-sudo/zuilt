import type { CampaignContextBundle } from '@zuilt/campaigns';
import type { FactView, PortfolioProjectView } from '@zuilt/identity';

/**
 * Grounding (spec §9: "The system must never invent professional experience,
 * qualifications, or achievements"). Every AI-written statement in an application draft
 * must rest on the user's own records, and this module checks that deterministically —
 * the model's word is never taken for it.
 *
 * Sources: only information the user provided or verified, inside the application's
 * campaign scope (getCampaignContext): verified/user-provided profile facts, this
 * campaign's own facts, this campaign's user-written context, and confirmed portfolio
 * projects whose reuse an owner/admin authorised. Unverified AI suggestions are never
 * sources. Each source gets a short reference (S1, S2 …) the model must cite.
 *
 * A statement ("segment") is removed when it
 *  - cites references that do not exist (they are dropped; a claim left with none fails),
 *  - contains a number (years, percentages, amounts, dates) that the sources it cites do
 *    not contain,
 *  - mentions a skill or technology the user's sources never mention,
 *  - names an organisation, product, place or credential (a capitalised name) found
 *    neither in the user's sources nor in the opening's own title/company/location,
 *  - makes a first-person experience claim ("I led…", "my experience…") without citing
 *    any source.
 * The checks are conservative on purpose: a removed sentence is listed in the report so
 * the user can see it and, if it is true, add the information to their profile.
 */

export type SourceType = 'fact' | 'campaign_fact' | 'context' | 'portfolio_project';

export interface GroundingSource {
  /** Short reference the model cites, e.g. "S3". */
  ref: string;
  type: SourceType;
  id: string;
  category: string;
  label: string;
  /** Everything the source says, as searchable text. */
  text: string;
  /** True when the fact was taken from the CV version this application uses. */
  fromSelectedCv: boolean;
}

export interface Segment {
  text: string;
  refs: string[];
}

export type RemovalCode =
  | 'unknown_reference'
  | 'unsupported_number'
  | 'unsupported_skill'
  | 'unsupported_name'
  | 'uncited_claim'
  | 'empty';

export interface RemovalReason {
  code: RemovalCode;
  value?: string;
}

export interface RemovedStatement {
  text: string;
  reasons: RemovalReason[];
}

export interface CitedSource {
  ref: string;
  type: SourceType;
  id: string;
  label: string;
}

export interface GroundingReport {
  /** The sources the kept statements cite. */
  sources: CitedSource[];
  removed: RemovedStatement[];
  /** Notes for the reader, e.g. numbers in a user edit that no source contains. */
  warnings: string[];
  checked: number;
  kept: number;
}

export interface GroundingVocabulary {
  /** The opening's title, company and location, and the campaign's target role, industry and location. */
  target: string[];
  /** The opening's description and requirements (for statements about the role, never as evidence). */
  listing: string[];
  /** Skills and technologies to check claims against. */
  skills: string[];
}

const clip = (value: string, max: number) =>
  value.length > max ? `${value.slice(0, max - 1)}…` : value;

function valueText(value: Record<string, unknown>): string {
  const parts: string[] = [];
  for (const v of Object.values(value)) {
    if (typeof v === 'string') parts.push(v);
    else if (Array.isArray(v)) parts.push(...v.filter((x): x is string => typeof x === 'string'));
  }
  return parts.join('. ');
}

const usableFact = (f: FactView) =>
  !f.rejected &&
  (f.verificationStatus === 'user_provided' || f.verificationStatus === 'user_verified');

/**
 * The sources an application in this campaign may draw on. Facts from the application's
 * CV version come first so the model prefers them.
 */
export function buildGroundingSources(
  bundle: CampaignContextBundle,
  options: { cvVersionId?: string | null; max?: number } = {},
): GroundingSource[] {
  const max = options.max ?? 120;
  const out: Omit<GroundingSource, 'ref'>[] = [];
  const fact = (f: FactView, type: SourceType) => ({
    type,
    id: f.id,
    category: f.category,
    label: clip(f.label, 300),
    text: clip(
      [f.label, valueText(f.value)].filter((x, i) => x && (i === 0 || x !== f.label)).join('. '),
      4000,
    ),
    fromSelectedCv: !!options.cvVersionId && f.sourceCvVersionId === options.cvVersionId,
  });
  const facts = [
    ...bundle.campaignFacts.filter(usableFact).map((f) => fact(f, 'campaign_fact')),
    ...bundle.identityFacts.filter(usableFact).map((f) => fact(f, 'fact')),
  ];
  facts.sort((a, b) => Number(b.fromSelectedCv) - Number(a.fromSelectedCv));
  out.push(...facts);
  for (const p of bundle.portfolioProjects.filter(
    (p: PortfolioProjectView) => p.status === 'confirmed',
  )) {
    out.push({
      type: 'portfolio_project',
      id: p.id,
      category: 'project',
      label: clip(p.name, 300),
      text: clip(
        [p.name, p.role, p.description, p.technologies.join(', '), p.url]
          .filter(Boolean)
          .join('. '),
        4000,
      ),
      fromSelectedCv: false,
    });
  }
  for (const c of bundle.context) {
    if (c.verificationStatus === 'ai_inferred_unverified') continue;
    out.push({
      type: 'context',
      id: c.id,
      category: c.kind,
      label: clip(c.body, 300),
      text: clip(c.body, 4000),
      fromSelectedCv: false,
    });
  }
  return out.slice(0, max).map((s, i) => ({ ...s, ref: `S${i + 1}` }));
}

/** The user's full name from their profile, used for signatures (never written by the model). */
export function userFullName(bundle: CampaignContextBundle): string | null {
  const f = [...bundle.campaignFacts, ...bundle.identityFacts].find(
    (x) => x.category === 'name' && usableFact(x),
  );
  const name = f && typeof f.value.fullName === 'string' ? f.value.fullName.trim() : '';
  return name || null;
}

// ---------------------------------------------------------------------------
// Text helpers
// ---------------------------------------------------------------------------

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Word-bounded mention of `term` in `text` (both compared lower-case unless caseSensitive). */
export function mentions(text: string, term: string, caseSensitive = false): boolean {
  const t = term.trim();
  if (!t) return false;
  const re = new RegExp(
    `(^|[^\\p{L}\\p{N}+#.])${escapeRe(t)}(?![\\p{L}\\p{N}+#])`,
    caseSensitive ? 'u' : 'iu',
  );
  return re.test(text);
}

/** Skill names that are also ordinary English words: matched with their exact casing only. */
const AMBIGUOUS_SKILLS = new Set([
  'go',
  'rust',
  'ruby',
  'swift',
  'spring',
  'rest',
  'git',
  'excel',
  'java',
  'sales',
  'marketing',
  'communication',
  'accounting',
  'r',
  'c',
]);

export function mentionsSkill(text: string, skill: string): boolean {
  const s = skill.trim();
  if (!s) return false;
  const exactOnly = s.length <= 3 || AMBIGUOUS_SKILLS.has(s.toLowerCase());
  return mentions(text, s, exactOnly);
}

/** Numbers as written (1,200 → 1200; 4.5; 30%). */
export function extractNumbers(text: string): string[] {
  return [...text.matchAll(/\d+(?:[.,]\d+)*/g)].map((m) => m[0].replace(/,(?=\d{3}\b)/g, ''));
}

export function containsNumber(haystack: string, n: string): boolean {
  const normalised = haystack.replace(/(\d),(?=\d{3}\b)/g, '$1');
  return new RegExp(`(^|[^\\d.])${escapeRe(n)}(?![\\d])`).test(normalised);
}

/** Capitalised words that are not names (sentence furniture, pronouns, months, days). */
const NOT_NAMES = new Set(
  [
    'i',
    "i'm",
    "i've",
    "i'd",
    "i'll",
    'im',
    'ive',
    'my',
    'me',
    'the',
    'a',
    'an',
    'this',
    'that',
    'these',
    'those',
    'in',
    'at',
    'as',
    'on',
    'of',
    'for',
    'from',
    'to',
    'with',
    'and',
    'but',
    'or',
    'also',
    'dear',
    'hello',
    'hi',
    'thank',
    'thanks',
    'sincerely',
    'regards',
    'best',
    'kind',
    'yours',
    'hiring',
    'manager',
    'team',
    'recruiter',
    'we',
    'you',
    'your',
    'it',
    'its',
    'our',
    'while',
    'when',
    'during',
    'over',
    'after',
    'before',
    'since',
    'please',
    'looking',
    'mr',
    'ms',
    'mrs',
    'dr',
    'january',
    'february',
    'march',
    'april',
    'may',
    'june',
    'july',
    'august',
    'september',
    'october',
    'november',
    'december',
    'monday',
    'tuesday',
    'wednesday',
    'thursday',
    'friday',
    'saturday',
    'sunday',
    'cv',
    'role',
    'position',
    'opportunity',
  ].map((w) => w.toLowerCase()),
);

/** Capitalised words that do not start a sentence — candidate names of organisations, products, places. */
export function candidateNames(text: string): string[] {
  const names: string[] = [];
  const sentences = text.split(/(?<=[.!?:;])\s+|\n+/);
  for (const sentence of sentences) {
    const words = sentence.split(/\s+/).filter(Boolean);
    words.forEach((raw, index) => {
      const word = raw.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}+#]+$/gu, '').replace(/['’]s$/u, '');
      if (!word || index === 0) return;
      if (!/^\p{Lu}/u.test(word)) return;
      if (NOT_NAMES.has(word.toLowerCase())) return;
      names.push(word);
    });
  }
  return names;
}

const FIRST_PERSON_CLAIM =
  /\b(i|i['’]ve|i['’]m|my|me)\b[^.!?]*\b(experience[ds]?|worked|work at|built|led|lead|managed|manage|developed|designed|delivered|launched|created|implemented|achieved|increased|reduced|grew|shipped|founded|certified|graduated|studied|degree|years?|expert|proficient|skilled|specialis(?:e|ed|t)|speciali[sz]ed|mentored|owned)\b/i;

export function isFirstPersonClaim(text: string): boolean {
  return FIRST_PERSON_CLAIM.test(text);
}

// ---------------------------------------------------------------------------
// Checks
// ---------------------------------------------------------------------------

export interface GroundingContext {
  sources: GroundingSource[];
  vocabulary: GroundingVocabulary;
}

function sourcesText(sources: readonly GroundingSource[]): string {
  return sources.map((s) => s.text).join('\n');
}

export interface SegmentCheck {
  ok: boolean;
  refs: string[];
  reasons: RemovalReason[];
}

/**
 * Check one statement the model wrote. `claim` for anything that may speak for the user
 * (letters, messages); `strict` for statements that always speak about the applicant and
 * must cite (CV summaries, application answers); `advice` for suggestions to the user (CV
 * recommendations), which may name the listing's requirements but still may not invent
 * numbers or names.
 */
export type CheckMode = 'claim' | 'strict' | 'advice';

export function checkSegment(
  segment: Segment,
  ctx: GroundingContext,
  checkMode: CheckMode = 'claim',
): SegmentCheck {
  // 'strict': every statement speaks about the applicant (summaries, answers) and must cite.
  const mode: 'claim' | 'advice' = checkMode === 'advice' ? 'advice' : 'claim';
  const text = segment.text.trim();
  const reasons: RemovalReason[] = [];
  if (!text) return { ok: false, refs: [], reasons: [{ code: 'empty' }] };
  const byRef = new Map(ctx.sources.map((s) => [s.ref, s]));
  const refs = [...new Set(segment.refs.map((r) => r.trim().toUpperCase()))].filter((r) =>
    byRef.has(r),
  );
  const unknown = segment.refs.filter((r) => !byRef.has(r.trim().toUpperCase()));
  const cited = refs.map((r) => byRef.get(r)!);
  const citedText = sourcesText(cited);
  const allText = sourcesText(ctx.sources);
  const target = ctx.vocabulary.target.join('\n');
  const listing = ctx.vocabulary.listing.join('\n');
  const claim = checkMode === 'strict' || (mode === 'claim' && isFirstPersonClaim(text));

  if (mode === 'claim' && claim && refs.length === 0) {
    reasons.push(
      unknown.length
        ? { code: 'unknown_reference', value: clip(unknown.join(', '), 60) }
        : { code: 'uncited_claim' },
    );
  }

  // Numbers: in a claim, only what the cited sources say; in advice, what any source or
  // the listing says. Numbers that are part of the opening's own title/company are fine.
  const numberPool = mode === 'claim' ? citedText : `${allText}\n${listing}`;
  for (const n of extractNumbers(text)) {
    if (containsNumber(numberPool, n) || containsNumber(target, n)) continue;
    if (mode === 'claim' && !claim && containsNumber(listing, n)) continue;
    reasons.push({ code: 'unsupported_number', value: n });
  }

  // Skills: a claim may only name skills the user's records mention.
  if (mode === 'claim') {
    for (const skill of ctx.vocabulary.skills) {
      if (!mentionsSkill(text, skill)) continue;
      if (mentionsSkill(allText, skill) || mentions(allText, skill)) continue;
      reasons.push({ code: 'unsupported_skill', value: skill });
    }
  }

  // Names: organisations, products, places, credentials.
  const namePool =
    mode === 'advice' || !claim ? `${allText}\n${target}\n${listing}` : `${allText}\n${target}`;
  for (const name of candidateNames(text)) {
    if (mentions(namePool, name)) continue;
    if (
      reasons.some(
        (r) => r.code === 'unsupported_skill' && r.value?.toLowerCase() === name.toLowerCase(),
      )
    )
      continue;
    reasons.push({ code: 'unsupported_name', value: clip(name, 60) });
  }

  return { ok: reasons.length === 0, refs, reasons: dedupeReasons(reasons) };
}

function dedupeReasons(reasons: RemovalReason[]): RemovalReason[] {
  const seen = new Set<string>();
  return reasons.filter((r) => {
    const key = `${r.code}:${r.value ?? ''}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export interface FilterResult {
  kept: Segment[];
  removed: RemovedStatement[];
}

/** Keep the statements that pass, with only their valid references. */
export function filterSegments(
  segments: readonly Segment[],
  ctx: GroundingContext,
  mode: CheckMode = 'claim',
): FilterResult {
  const kept: Segment[] = [];
  const removed: RemovedStatement[] = [];
  for (const segment of segments) {
    const result = checkSegment(segment, ctx, mode);
    if (result.ok) kept.push({ text: segment.text.trim(), refs: result.refs });
    else if (segment.text.trim())
      removed.push({ text: clip(segment.text.trim(), 600), reasons: result.reasons });
  }
  return { kept, removed };
}

export function citedSources(
  segments: readonly Segment[],
  sources: readonly GroundingSource[],
): CitedSource[] {
  const refs = new Set(segments.flatMap((s) => s.refs));
  return sources
    .filter((s) => refs.has(s.ref))
    .map((s) => ({ ref: s.ref, type: s.type, id: s.id, label: s.label }));
}

/**
 * Warnings for text a person wrote (edits). Their own words are theirs to send, so
 * nothing is removed; the reader is told what no record supports.
 */
export function reviewUserText(text: string, ctx: GroundingContext): string[] {
  const warnings: string[] = [];
  const allText = sourcesText(ctx.sources);
  const target = ctx.vocabulary.target.join('\n');
  const listing = ctx.vocabulary.listing.join('\n');
  const numbers = [
    ...new Set(
      extractNumbers(text).filter(
        (n) =>
          !containsNumber(allText, n) && !containsNumber(target, n) && !containsNumber(listing, n),
      ),
    ),
  ];
  if (numbers.length) {
    warnings.push(
      `Numbers not found in your profile: ${numbers.slice(0, 8).join(', ')}. Check they are accurate.`,
    );
  }
  const skills = [
    ...new Set(
      ctx.vocabulary.skills.filter((s) => mentionsSkill(text, s) && !mentions(allText, s)),
    ),
  ];
  if (skills.length) {
    warnings.push(
      `Skills not in your profile: ${skills.slice(0, 8).join(', ')}. Mention them only if they are true.`,
    );
  }
  return warnings;
}

export function reasonCopy(r: RemovalReason): string {
  switch (r.code) {
    case 'unknown_reference':
      return 'cited information that does not exist';
    case 'unsupported_number':
      return `the number “${r.value}” is not in your information`;
    case 'unsupported_skill':
      return `“${r.value}” is not in your information`;
    case 'unsupported_name':
      return `“${r.value}” is not in your information`;
    case 'uncited_claim':
      return 'a claim about your experience with no supporting information';
    case 'empty':
      return 'empty';
  }
}
