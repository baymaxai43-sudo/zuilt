/**
 * Grounding: the guard that keeps extraction from inventing facts (spec §4.6).
 *
 * Every value the model proposes must appear in the source text. Key fields
 * (names, titles, organisations, skills, links…) that are not found verbatim (after
 * normalisation) drop the whole item; optional fields that are not found are
 * dropped on their own; each item must carry a verbatim evidence quote. This holds
 * no matter what the model, or instructions hidden in the document, say.
 */

/** Lower-case, unify quotes/dashes/bullets, collapse whitespace. */
export function normaliseForMatch(value: string): string {
  return value
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\u2018\u2019\u201B\u2032]/g, "'")
    .replace(/[\u201C\u201D\u2033]/g, '"')
    .replace(/[\u2010-\u2015\u2212]/g, '-')
    .replace(/[\u2022\u25CF\u25AA\u25E6\u2023\u2043]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** A link as it may be written in a document: no scheme, no www., no trailing slash. */
export function normaliseUrlForMatch(value: string): string {
  return normaliseForMatch(value)
    .replace(/^[a-z][a-z0-9+.-]*:\/\//, '')
    .replace(/^www\./, '')
    .replace(/\/+$/, '');
}

export class GroundingIndex {
  readonly text: string;

  constructor(source: string) {
    this.text = normaliseForMatch(source);
  }

  /** True when the (non-empty) value occurs in the source. */
  has(value: string | null | undefined): value is string {
    if (typeof value !== 'string') return false;
    const needle = normaliseForMatch(value);
    return needle.length > 0 && this.text.includes(needle);
  }

  hasUrl(value: string | null | undefined): value is string {
    if (typeof value !== 'string') return false;
    const needle = normaliseUrlForMatch(value);
    return needle.length > 3 && this.text.includes(needle);
  }

  /** The value when grounded, otherwise undefined (for optional fields). */
  keep(value: string | null | undefined): string | undefined {
    return this.has(value) ? value.trim() : undefined;
  }
}

export function clampConfidence(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return Math.round(Math.min(1, Math.max(0, value)) * 100) / 100;
}
