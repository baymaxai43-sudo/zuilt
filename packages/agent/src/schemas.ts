import { z } from 'zod';
import { uuidParam } from '@zuilt/workspaces';
import { ANSWER_MAX_CHARS, CONVERSATION_TITLE_MAX, MESSAGE_MAX_CHARS } from './model';

/** API input schemas for M6. Every object is strict: unknown fields are rejected. */

// eslint-disable-next-line no-control-regex -- refusing control characters is the point
const noControl = (v: string) => !/[\u0000-\u001F\u007F]/.test(v);
// eslint-disable-next-line no-control-regex -- multi-line text keeps \n and \t only
const noControlMultiline = (v: string) => !/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(v);

const title = z
  .string()
  .trim()
  .min(1, 'Enter a title')
  .max(CONVERSATION_TITLE_MAX, `Use at most ${CONVERSATION_TITLE_MAX} characters`)
  .refine(noControl, 'Invalid characters');

export const createConversationInput = z
  .object({
    /** Omit or null for a workspace conversation. */
    campaignId: uuidParam.nullable().optional(),
    title: title.optional(),
  })
  .strict();
export type CreateConversationInput = z.output<typeof createConversationInput>;

export const renameConversationInput = z.object({ title }).strict();

export const postMessageInput = z
  .object({
    content: z
      .string({ error: 'Write a message' })
      .trim()
      .min(1, 'Write a message')
      .max(MESSAGE_MAX_CHARS, `Use at most ${MESSAGE_MAX_CHARS} characters`)
      .refine(noControlMultiline, 'Invalid characters'),
  })
  .strict();
export type PostMessageInput = z.output<typeof postMessageInput>;

export const answerClarificationInput = z
  .object({
    answer: z
      .string({ error: 'Write an answer' })
      .trim()
      .min(1, 'Write an answer')
      .max(ANSWER_MAX_CHARS, `Use at most ${ANSWER_MAX_CHARS} characters`)
      .refine(noControlMultiline, 'Invalid characters'),
  })
  .strict();

export const conversationListQuery = z
  .object({
    campaignId: uuidParam.optional(),
    /** Newest first; the sidebar's recent chats ask for a few. */
    limit: z.coerce.number().int().min(1).max(200).optional(),
  })
  .strict();
