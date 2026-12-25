import { z } from 'zod';
import { FACT_CATEGORIES, parseFactValue } from './facts';
import { CV_MIME_TYPES, MAX_CV_BYTES, mimeFromFilename } from './files';

/** API input schemas for M4. Every object is strict: unknown fields are rejected. */

// eslint-disable-next-line no-control-regex -- stripping control characters is the point
const noControl = (v: string) => !/[\u0000-\u001F\u007F]/.test(v);

export const cvTitle = z
  .string({ error: 'Enter a title' })
  .trim()
  .min(1, 'Enter a title')
  .max(120, 'Use at most 120 characters')
  .refine(noControl, 'Invalid characters');

export const startCvUploadInput = z
  .object({
    fileName: z
      .string()
      .trim()
      .min(1)
      .max(255)
      .refine((v) => noControl(v) && !/[/\\]/.test(v), 'Invalid file name'),
    mimeType: z.enum(CV_MIME_TYPES, { error: 'Upload a PDF or DOCX file' }),
    sizeBytes: z
      .number()
      .int()
      .min(1, 'The file is empty')
      .max(MAX_CV_BYTES, 'The file is larger than 10 MB'),
    /** Required for a new CV; ignored (must be absent) when uploading a new version. */
    title: cvTitle.optional(),
    cvId: z.uuid().optional(),
  })
  .strict()
  .superRefine((v, ctx) => {
    if (mimeFromFilename(v.fileName) !== v.mimeType) {
      ctx.addIssue({ code: 'custom', path: ['fileName'], message: 'Upload a .pdf or .docx file' });
    }
    if (!v.cvId && !v.title) {
      ctx.addIssue({ code: 'custom', path: ['title'], message: 'Enter a title' });
    }
    if (v.cvId && v.title) {
      ctx.addIssue({ code: 'custom', path: ['title'], message: 'Rename the CV separately' });
    }
  });
export type StartCvUploadInput = z.output<typeof startCvUploadInput>;

export const updateCvInput = z
  .object({
    title: cvTitle.optional(),
    /** Empty string clears the description. */
    description: z.string().trim().max(2000, 'Use at most 2000 characters').optional(),
    targetRoles: z
      .array(z.string().trim().min(1).max(80).refine(noControl, 'Invalid characters'))
      .max(10, 'Add at most 10 roles')
      .optional(),
  })
  .strict()
  .refine(
    (v) => v.title !== undefined || v.description !== undefined || v.targetRoles !== undefined,
    {
      message: 'Nothing to update',
    },
  );
export type UpdateCvInput = z.output<typeof updateCvInput>;

export const factCategory = z.enum(FACT_CATEGORIES);

export const addFactInput = z
  .object({ category: factCategory, value: z.record(z.string(), z.unknown()) })
  .strict()
  .transform((v, ctx) => {
    try {
      return { category: v.category, value: parseFactValue(v.category, v.value) };
    } catch (error) {
      for (const issue of (error as z.ZodError).issues ?? []) {
        ctx.addIssue({
          code: 'custom',
          path: ['value', ...issue.path.map(String)],
          message: issue.message,
        });
      }
      return z.NEVER;
    }
  });
export type AddFactInput = z.output<typeof addFactInput>;

export const editFactInput = z.object({ value: z.record(z.string(), z.unknown()) }).strict();

export const reviewFactInput = z.object({ decision: z.enum(['accept', 'reject']) }).strict();

export const addPortfolioSourceInput = z
  .object({ url: z.string().trim().min(1, 'Enter a link').max(2048) })
  .strict();

export const reviewProjectInput = z
  .object({
    decision: z.enum(['confirm', 'reject']),
    edits: z
      .object({
        name: z.string().trim().min(1).max(200).optional(),
        description: z.string().trim().max(2000).optional(),
        url: z
          .string()
          .trim()
          .max(2048)
          .refine((v) => v === '' || /^https?:\/\/[^\s]+$/i.test(v), 'Enter a full http(s) link')
          .optional(),
        role: z.string().trim().max(200).optional(),
        technologies: z.array(z.string().trim().min(1).max(60)).max(30).optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

export const portfolioReuseInput = z.object({ authorized: z.boolean() }).strict();
