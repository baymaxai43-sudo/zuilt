import { z } from 'zod';
import {
  AUTOMATION_DAILY_CAP_MAX,
  AUTOMATION_MODES,
  CAMPAIGN_EXPERIENCE_LEVELS,
  EXTERNAL_ACTION_TYPES,
  CONTEXT_KINDS,
  DISCOVERY_FREQUENCIES,
  EMPLOYMENT_TYPES,
  SALARY_PERIODS,
  STATUS_ACTIONS,
  WORK_ARRANGEMENTS,
} from './model';

/** API input schemas for M5. Every object is strict: unknown fields are rejected. */

// eslint-disable-next-line no-control-regex -- refusing control characters is the point
const noControl = (v: string) => !/[\u0000-\u001F\u007F]/.test(v);
// eslint-disable-next-line no-control-regex -- multi-line text keeps \n and \t only
const noControlMultiline = (v: string) => !/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(v);

const requiredText = (label: string, max: number) =>
  z
    .string({ error: `Enter ${label}` })
    .trim()
    .min(1, `Enter ${label}`)
    .max(max, `Use at most ${max} characters`)
    .refine(noControl, 'Invalid characters');

/** Optional text; "" clears it (sent as null). */
const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max, `Use at most ${max} characters`)
    .refine(noControl, 'Invalid characters')
    .transform((v) => (v === '' ? null : v))
    .nullable();

/** A list of short labels: trimmed, empty items dropped, case-insensitive duplicates removed. */
const labelList = (maxItems: number, maxLen: number) =>
  z
    .array(
      z
        .string()
        .trim()
        .max(maxLen, `Use at most ${maxLen} characters per item`)
        .refine(noControl, 'Invalid characters'),
    )
    .transform((items) => {
      const seen = new Set<string>();
      return items.filter((v) => {
        const key = v.toLowerCase();
        if (!v || seen.has(key)) return false;
        seen.add(key);
        return true;
      });
    })
    .refine((items) => items.length <= maxItems, `Add at most ${maxItems} items`);

const enumList = <T extends readonly [string, ...string[]]>(values: T) =>
  z
    .array(z.enum(values))
    .max(values.length)
    .transform((items) => [...new Set(items)]);

const hostName = z
  .string()
  .trim()
  .transform((v) =>
    v
      .toLowerCase()
      .replace(/^https?:\/\//, '')
      .replace(/\/.*$/, '')
      .replace(/\.$/, ''),
  )
  .pipe(
    z
      .string()
      .max(253)
      .regex(
        /^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])?$/,
        'Use a domain such as jobs.example.com',
      ),
  );

/** Automation permission (spec §11). Limited needs a daily cap and allowed actions. */
export const automationInput = z
  .object({
    mode: z.enum(AUTOMATION_MODES),
    dailyCap: z.number().int().min(1).max(AUTOMATION_DAILY_CAP_MAX).nullable().optional(),
    allowedActions: z
      .array(z.enum(EXTERNAL_ACTION_TYPES))
      .max(EXTERNAL_ACTION_TYPES.length)
      .transform((v) => [...new Set(v)])
      .optional(),
    allowedDestinations: z
      .array(hostName)
      .max(50, 'List at most 50 destinations')
      .transform((v) => [...new Set(v)])
      .optional(),
  })
  .strict()
  .superRefine((v, ctx) => {
    if (v.mode === 'limited') {
      if (v.dailyCap == null) {
        ctx.addIssue({ code: 'custom', path: ['dailyCap'], message: 'Set a daily cap' });
      }
      if (!v.allowedActions?.length) {
        ctx.addIssue({
          code: 'custom',
          path: ['allowedActions'],
          message: 'Choose at least one action ZUILT may take without asking',
        });
      }
    }
  })
  .transform((v) =>
    v.mode === 'limited'
      ? {
          mode: v.mode,
          dailyCap: v.dailyCap ?? null,
          allowedActions: v.allowedActions ?? [],
          allowedDestinations: v.allowedDestinations ?? [],
        }
      : { mode: v.mode, dailyCap: null, allowedActions: [], allowedDestinations: [] },
  );
export type AutomationInput = z.output<typeof automationInput>;

const amount = z.number().int('Use whole numbers').min(0).max(100_000_000);

export const salaryInput = z
  .object({
    min: amount.nullable().optional(),
    max: amount.nullable().optional(),
    currency: z
      .string()
      .trim()
      .transform((v) => v.toUpperCase())
      .pipe(z.string().regex(/^[A-Z]{3}$/, 'Use a 3-letter currency code (e.g. GBP)')),
    period: z.enum(SALARY_PERIODS),
  })
  .strict()
  .superRefine((v, ctx) => {
    if (v.min == null && v.max == null) {
      ctx.addIssue({ code: 'custom', path: ['min'], message: 'Enter a minimum or a maximum' });
    }
    if (v.min != null && v.max != null && v.min > v.max) {
      ctx.addIssue({
        code: 'custom',
        path: ['max'],
        message: 'Maximum must be at least the minimum',
      });
    }
  });
export type SalaryInput = z.output<typeof salaryInput>;

const campaignShape = {
  name: requiredText('a campaign name', 120),
  targetRole: requiredText('the target role', 120),
  targetIndustry: optionalText(120).optional(),
  targetLocation: optionalText(200).optional(),
  workArrangements: enumList(WORK_ARRANGEMENTS).optional(),
  employmentTypes: enumList(EMPLOYMENT_TYPES).optional(),
  experienceLevel: z.enum(CAMPAIGN_EXPERIENCE_LEVELS).nullable().optional(),
  salary: salaryInput.nullable().optional(),
  targetCompanies: labelList(50, 120).optional(),
  excludedCompanies: labelList(50, 120).optional(),
  excludedIndustries: labelList(50, 120).optional(),
  requiredSkills: labelList(50, 80).optional(),
  preferredSkills: labelList(50, 80).optional(),
  instructions: z
    .string()
    .trim()
    .max(4000, 'Use at most 4000 characters')
    .refine(noControlMultiline, 'Invalid characters')
    .transform((v) => (v === '' ? null : v))
    .nullable()
    .optional(),
  discoveryFrequency: z.enum(DISCOVERY_FREQUENCIES).optional(),
};

type CampaignFieldsOut = {
  targetCompanies?: string[] | undefined;
  excludedCompanies?: string[] | undefined;
};

function noTargetExcludedOverlap(v: CampaignFieldsOut, ctx: z.RefinementCtx) {
  if (!v.targetCompanies || !v.excludedCompanies) return;
  const excluded = new Set(v.excludedCompanies.map((c) => c.toLowerCase()));
  if (v.targetCompanies.some((c) => excluded.has(c.toLowerCase()))) {
    ctx.addIssue({
      code: 'custom',
      path: ['excludedCompanies'],
      message: 'A company cannot be both targeted and excluded',
    });
  }
}

export const createCampaignInput = z
  .object({ ...campaignShape, automation: automationInput.optional() })
  .strict()
  .superRefine(noTargetExcludedOverlap);
export type CreateCampaignInput = z.output<typeof createCampaignInput>;

export const updateCampaignInput = z
  .object(campaignShape)
  .partial()
  .strict()
  .superRefine(noTargetExcludedOverlap)
  .refine((v) => Object.values(v).some((x) => x !== undefined), { message: 'Nothing to update' });
export type UpdateCampaignInput = z.output<typeof updateCampaignInput>;

export const campaignStatusInput = z.object({ action: z.enum(STATUS_ACTIONS) }).strict();

export const deleteCampaignInput = z
  .object({ confirmName: z.string({ error: 'Type the campaign name' }).max(200) })
  .strict();

export const setCampaignCvsInput = z
  .object({
    cvIds: z.array(z.uuid('Invalid CV')).max(5, 'Choose at most 5 CVs'),
    primaryCvId: z.uuid('Invalid CV').nullable(),
  })
  .strict()
  .superRefine((v, ctx) => {
    if (new Set(v.cvIds).size !== v.cvIds.length) {
      ctx.addIssue({ code: 'custom', path: ['cvIds'], message: 'Each CV can be chosen once' });
    }
    if (v.cvIds.length === 0 ? v.primaryCvId !== null : !v.cvIds.includes(v.primaryCvId ?? '')) {
      ctx.addIssue({
        code: 'custom',
        path: ['primaryCvId'],
        message: 'Mark one of the chosen CVs as primary',
      });
    }
  });
export type SetCampaignCvsInput = z.output<typeof setCampaignCvsInput>;

const contextBody = z
  .string({ error: 'Write the context' })
  .trim()
  .min(1, 'Write the context')
  .max(4000, 'Use at most 4000 characters')
  .refine(noControlMultiline, 'Invalid characters');

/** A review date (YYYY-MM-DD, today or later is up to the client) for §6.4 review policy. */
const reviewAfter = z.iso.date('Use a date (YYYY-MM-DD)').nullable();

export const addContextInput = z
  .object({
    kind: z.enum(CONTEXT_KINDS),
    body: contextBody,
    reviewAfter: reviewAfter.optional(),
  })
  .strict();
export type AddContextInput = z.output<typeof addContextInput>;

export const updateContextInput = z
  .object({
    kind: z.enum(CONTEXT_KINDS).optional(),
    body: contextBody.optional(),
    /** null clears the review date. */
    reviewAfter: reviewAfter.optional(),
  })
  .strict()
  .refine((v) => v.kind !== undefined || v.body !== undefined || v.reviewAfter !== undefined, {
    message: 'Nothing to update',
  });
export type UpdateContextInput = z.output<typeof updateContextInput>;

export const campaignListQuery = z.enum(['current', 'archived', 'all']).default('current');

/** camelCase API input → the snake_case field object the SQL functions accept. */
export function toCampaignFields(
  input: Partial<CreateCampaignInput>,
): Record<string, string | number | string[] | null> {
  const out: Record<string, string | number | string[] | null> = {};
  const map: Record<string, string> = {
    name: 'name',
    targetRole: 'target_role',
    targetIndustry: 'target_industry',
    targetLocation: 'target_location',
    workArrangements: 'work_arrangements',
    employmentTypes: 'employment_types',
    experienceLevel: 'experience_level',
    targetCompanies: 'target_companies',
    excludedCompanies: 'excluded_companies',
    excludedIndustries: 'excluded_industries',
    requiredSkills: 'required_skills',
    preferredSkills: 'preferred_skills',
    instructions: 'instructions',
    discoveryFrequency: 'discovery_frequency',
  };
  for (const [key, column] of Object.entries(map)) {
    const value = (input as Record<string, unknown>)[key];
    if (value !== undefined) out[column] = value as string | number | string[] | null;
  }
  if (input.salary !== undefined) {
    const s = input.salary;
    out.salary_min = s?.min ?? null;
    out.salary_max = s?.max ?? null;
    out.salary_currency = s ? s.currency : null;
    out.salary_period = s ? s.period : null;
  }
  return out;
}
