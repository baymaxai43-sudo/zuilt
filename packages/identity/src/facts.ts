import { z } from 'zod';

/**
 * Professional fact categories and the shape of each fact's value (spec §3.3).
 * The database stores `value` as a JSON object and checks the category; these
 * schemas are the authoritative shape for every write (user input and extraction).
 */

export const FACT_CATEGORIES = [
  'name',
  'headline',
  'summary',
  'contact',
  'skill',
  'experience',
  'education',
  'certification',
  'project',
  'achievement',
  'link',
  'career_preference',
  'employment_preference',
  'experience_level',
  'language',
] as const;
export type FactCategory = (typeof FACT_CATEGORIES)[number];

export const VERIFICATION_STATUSES = [
  'user_provided',
  'ai_extracted_unverified',
  'user_verified',
] as const;
export type VerificationStatus = (typeof VERIFICATION_STATUSES)[number];

/** `agent`: an unverified suggestion the assistant took from the user's own words (M6). */
export const FACT_SOURCES = ['user', 'cv', 'portfolio', 'agent'] as const;
export type FactSource = (typeof FACT_SOURCES)[number];

const text = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    // eslint-disable-next-line no-control-regex -- stripping control characters is the point
    .refine((v) => !/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(v), 'Invalid characters');
const optionalText = (max: number) => text(max).optional();
const httpUrl = z
  .string()
  .trim()
  .max(2048)
  .refine((v) => {
    try {
      const u = new URL(v);
      return (u.protocol === 'https:' || u.protocol === 'http:') && !u.username && !u.password;
    } catch {
      return false;
    }
  }, 'Enter a full http(s) link');
/** Free-form dates as written in a CV ("Jan 2020", "2019", "Present"). */
const looseDate = optionalText(40);

export const EXPERIENCE_LEVELS = [
  'student',
  'entry',
  'junior',
  'mid',
  'senior',
  'lead',
  'executive',
] as const;
export const LINK_KINDS = ['github', 'linkedin', 'portfolio', 'website', 'other'] as const;
export const CONTACT_KINDS = ['email', 'phone', 'location', 'other'] as const;
export const EMPLOYMENT_PREFERENCE_KINDS = [
  'employment_type',
  'work_mode',
  'location',
  'salary',
  'availability',
  'other',
] as const;

export const FACT_VALUE_SCHEMAS = {
  name: z.object({ fullName: text(200) }).strict(),
  headline: z.object({ text: text(300) }).strict(),
  summary: z.object({ text: text(4000) }).strict(),
  contact: z.object({ kind: z.enum(CONTACT_KINDS), value: text(300) }).strict(),
  skill: z.object({ name: text(100), level: optionalText(60) }).strict(),
  experience: z
    .object({
      title: text(200),
      organization: text(200),
      location: optionalText(200),
      startDate: looseDate,
      endDate: looseDate,
      current: z.boolean().optional(),
      description: optionalText(4000),
    })
    .strict(),
  education: z
    .object({
      institution: text(200),
      qualification: optionalText(200),
      field: optionalText(200),
      startDate: looseDate,
      endDate: looseDate,
    })
    .strict(),
  certification: z.object({ name: text(200), issuer: optionalText(200), date: looseDate }).strict(),
  project: z
    .object({
      name: text(200),
      description: optionalText(2000),
      url: httpUrl.optional(),
      technologies: z.array(text(60)).max(30).optional(),
    })
    .strict(),
  achievement: z.object({ text: text(1000) }).strict(),
  link: z.object({ kind: z.enum(LINK_KINDS), url: httpUrl }).strict(),
  career_preference: z.object({ text: text(1000) }).strict(),
  employment_preference: z
    .object({ kind: z.enum(EMPLOYMENT_PREFERENCE_KINDS), value: text(300) })
    .strict(),
  experience_level: z.object({ level: z.enum(EXPERIENCE_LEVELS) }).strict(),
  language: z.object({ name: text(80), proficiency: optionalText(80) }).strict(),
} satisfies Record<FactCategory, z.ZodType>;

export type FactValue<C extends FactCategory = FactCategory> = z.output<
  (typeof FACT_VALUE_SCHEMAS)[C]
>;

/** Validate a value for a category; returns the normalised value (trimmed, no undefined keys). */
export function parseFactValue(category: FactCategory, value: unknown): Record<string, unknown> {
  const parsed = FACT_VALUE_SCHEMAS[category].parse(value) as Record<string, unknown>;
  return stripUndefined(parsed);
}

export function stripUndefined(value: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined));
}

/** One-line label for a fact value, for lists and audit-free UI summaries. */
export function factLabel(category: FactCategory, value: Record<string, unknown>): string {
  const v = value as Record<string, string | undefined>;
  switch (category) {
    case 'name':
      return v.fullName ?? '';
    case 'headline':
    case 'summary':
    case 'achievement':
    case 'career_preference':
      return v.text ?? '';
    case 'contact':
    case 'employment_preference':
      return v.value ?? '';
    case 'skill':
    case 'certification':
    case 'project':
    case 'language':
      return v.name ?? '';
    case 'experience':
      return [v.title, v.organization].filter(Boolean).join(' · ');
    case 'education':
      return [v.qualification, v.institution].filter(Boolean).join(' · ');
    case 'link':
      return v.url ?? '';
    case 'experience_level':
      return v.level ?? '';
  }
}
