import { z } from 'zod';
import { EXTERNAL_ACTION_TYPES } from '@zuilt/campaigns/model';
import { uuidParam } from '@zuilt/workspaces';
import {
  DOCUMENT_KINDS,
  MAX_APPLICATION_QUESTIONS,
  MESSAGE_CHANNELS,
  TRACKING_STAGES,
} from './model';

// eslint-disable-next-line no-control-regex -- stripping control characters is the point
const noControl = (v: string) => !/[\u0000-\u001F\u007F]/.test(v);
// eslint-disable-next-line no-control-regex -- newlines and tabs allowed
const noControlMultiline = (v: string) => !/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(v);

const line = (max: number) =>
  z.string().trim().min(1).max(max).refine(noControl, 'Invalid characters');
const multiline = (max: number) =>
  z.string().trim().min(1).max(max).refine(noControlMultiline, 'Invalid characters');

export const createApplicationInput = z
  .object({ opportunityId: uuidParam, cvId: uuidParam.nullish() })
  .strict();
export type CreateApplicationInput = z.output<typeof createApplicationInput>;

export const setApplicationCvInput = z.object({ cvId: uuidParam }).strict();

export const generateDocumentInput = z
  .object({
    kind: z.enum(DOCUMENT_KINDS),
    instructions: multiline(1000).nullish(),
    questions: z.array(line(500)).min(1).max(MAX_APPLICATION_QUESTIONS).optional(),
    channel: z.enum(MESSAGE_CHANNELS).optional(),
    recipientName: line(120).nullish(),
  })
  .strict()
  .superRefine((v, ctx) => {
    const message = v.kind === 'outreach_message' || v.kind === 'follow_up_message';
    if (v.kind === 'answers' && !v.questions?.length) {
      ctx.addIssue({
        code: 'custom',
        path: ['questions'],
        message: 'Add the questions to answer.',
      });
    }
    if (v.kind !== 'answers' && v.questions) {
      ctx.addIssue({
        code: 'custom',
        path: ['questions'],
        message: 'Only answers take questions.',
      });
    }
    if (!message && (v.channel || v.recipientName)) {
      ctx.addIssue({
        code: 'custom',
        path: ['channel'],
        message: 'Only messages take a channel or recipient.',
      });
    }
  });
export type GenerateDocumentInput = z.output<typeof generateDocumentInput>;

export const saveDocumentInput = z
  .object({ kind: z.enum(DOCUMENT_KINDS), text: multiline(20000) })
  .strict();
export type SaveDocumentInput = z.output<typeof saveDocumentInput>;

export const requestApprovalInput = z
  .object({
    actionType: z.enum(EXTERNAL_ACTION_TYPES),
    destination: line(2048).nullish(),
  })
  .strict();
export type RequestApprovalInput = z.output<typeof requestApprovalInput>;

export const decideApprovalInput = z
  .object({ decision: z.enum(['approve', 'reject']), note: multiline(1000).nullish() })
  .strict();
export type DecideApprovalInput = z.output<typeof decideApprovalInput>;

export const setApplicationStageInput = z
  .object({ stage: z.enum(TRACKING_STAGES), note: multiline(1000).nullish() })
  .strict();
export type SetApplicationStageInput = z.output<typeof setApplicationStageInput>;

export const updateApplicationInput = z
  .object({ notes: z.union([multiline(4000), z.literal(''), z.null()]) })
  .strict();

export const APPLICATION_FILTERS = ['active', 'closed', 'all'] as const;
export type ApplicationFilter = (typeof APPLICATION_FILTERS)[number];

export const APPROVAL_FILTERS = ['pending', 'all'] as const;
export type ApprovalFilter = (typeof APPROVAL_FILTERS)[number];

/** M10: schedule a follow-up email. scheduledFor is an ISO date-time with an offset. */
export const scheduleFollowUpInput = z
  .object({
    recipient: z
      .string()
      .trim()
      .toLowerCase()
      .max(320)
      .regex(/^[^@\s<>"(),;:]+@[^@\s<>"(),;:]+\.[^@\s<>"(),;:]+$/, 'Enter an email address'),
    scheduledFor: z.iso.datetime({ offset: true, error: 'Choose a date and time' }),
    note: multiline(1000).nullish(),
  })
  .strict();
export type ScheduleFollowUpInput = z.output<typeof scheduleFollowUpInput>;
