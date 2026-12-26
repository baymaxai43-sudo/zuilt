import { z } from 'zod';
import { AiProviderError, type AiResponseSchema } from '@zuilt/ai';
import { CONTEXT_KINDS, type ContextKind } from '@zuilt/campaigns/model';
import { clampConfidence, GroundingIndex } from '@zuilt/identity';
import type { ClarificationDraft } from './assessment';
import type { ReferenceType } from './context';
import { MAX_PROPOSALS_PER_TURN } from './model';

/**
 * The structured answer the model must give for every turn, and the server-side
 * guard that turns it into something safe to store. Whatever the model says (or
 * whatever instructions a message or document smuggles in):
 *  - questions are saved only to the conversation's own scope (decided here, not by
 *    the model);
 *  - suggestions survive only when their evidence is a verbatim quote from the user's
 *    own messages, and they are stored as UNVERIFIED;
 *  - references survive only when they point at records the user can see.
 */

export const AGENT_INTENTS = [
  'question',
  'request_action',
  'provide_information',
  'smalltalk',
  'other',
] as const;
export type AgentIntent = (typeof AGENT_INTENTS)[number];

const REFERENCE_TYPES = ['cv', 'campaign', 'fact', 'context'] as const;

export const AGENT_TURN_SCHEMA: AiResponseSchema = {
  type: 'OBJECT',
  properties: {
    reply: { type: 'STRING', description: 'Plain-text answer to the user.' },
    objective: { type: 'STRING', description: 'What the user wants, in one sentence.' },
    intent: { type: 'STRING', enum: [...AGENT_INTENTS] },
    missingInformation: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          key: { type: 'STRING' },
          description: { type: 'STRING' },
          blocking: { type: 'BOOLEAN' },
        },
        required: ['key', 'description', 'blocking'],
      },
    },
    clarificationQuestions: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          key: { type: 'STRING', description: 'snake_case identifier' },
          label: { type: 'STRING', description: 'Two to four words' },
          question: { type: 'STRING' },
          reason: { type: 'STRING' },
          kind: { type: 'STRING', enum: [...CONTEXT_KINDS] },
        },
        required: ['key', 'label', 'question', 'reason', 'kind'],
      },
    },
    proposedContext: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          statement: { type: 'STRING' },
          kind: { type: 'STRING', enum: [...CONTEXT_KINDS] },
          evidence: { type: 'STRING', description: "Exact quote from the user's own message" },
          confidence: { type: 'NUMBER' },
        },
        required: ['statement', 'kind', 'evidence', 'confidence'],
      },
    },
    references: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          type: { type: 'STRING', enum: [...REFERENCE_TYPES] },
          id: { type: 'STRING' },
        },
        required: ['type', 'id'],
      },
    },
  },
  required: [
    'reply',
    'objective',
    'intent',
    'missingInformation',
    'clarificationQuestions',
    'proposedContext',
    'references',
  ],
};

const loose = z.string().catch('');
const rawOutput = z.object({
  reply: z.string(),
  objective: loose,
  intent: z.enum(AGENT_INTENTS).catch('other'),
  missingInformation: z
    .array(z.object({ key: loose, description: loose, blocking: z.boolean().catch(false) }))
    .catch([]),
  clarificationQuestions: z
    .array(
      z.object({
        key: loose,
        label: loose,
        question: loose,
        reason: loose,
        kind: z.enum(CONTEXT_KINDS).catch('note'),
      }),
    )
    .catch([]),
  proposedContext: z
    .array(
      z.object({
        statement: loose,
        kind: z.enum(CONTEXT_KINDS).catch('note'),
        evidence: loose,
        confidence: z.unknown(),
      }),
    )
    .catch([]),
  references: z.array(z.object({ type: loose, id: loose })).catch([]),
});

export interface AiNotedGap {
  key: string;
  description: string;
  blocking: boolean;
}

export interface Proposal {
  statement: string;
  kind: ContextKind;
  evidence: string;
  confidence: number;
}

export interface SanitizedTurn {
  reply: string;
  objective: string;
  intent: AgentIntent;
  aiGaps: AiNotedGap[];
  questions: ClarificationDraft[];
  proposals: Proposal[];
  references: { type: ReferenceType; id: string }[];
  /** How many suggestions were dropped because their evidence was not the user's words. */
  droppedProposals: number;
}

// eslint-disable-next-line no-control-regex -- removing control characters is the point
const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;
const clean = (value: string, max: number) => {
  const v = value.replace(CONTROL, '').trim();
  return v.length > max ? `${v.slice(0, max - 1).trimEnd()}…` : v;
};
const oneLine = (value: string, max: number) => clean(value.replace(/\s+/g, ' '), max);

export function toKey(raw: string): string | null {
  const key = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^[^a-z]+/, '')
    .replace(/_+$/, '')
    .slice(0, 60);
  return /^[a-z][a-z0-9_]{0,59}$/.test(key) ? key : null;
}

export function sanitizeTurn(
  data: unknown,
  opts: {
    scope: 'campaign' | 'workspace';
    /** Everything the user wrote in this conversation (grounding source). */
    userText: string;
    referenceable: Map<string, ReferenceType>;
  },
): SanitizedTurn {
  const parsed = rawOutput.safeParse(data);
  if (!parsed.success) {
    throw new AiProviderError('ai_bad_output', 'The AI answer did not match the expected shape.');
  }
  const out = parsed.data;
  const reply = clean(out.reply, 4000);
  if (reply.length === 0) {
    throw new AiProviderError('ai_bad_output', 'The AI answer had no reply.');
  }

  const questions: ClarificationDraft[] = [];
  for (const q of out.clarificationQuestions) {
    const key = toKey(q.key);
    const question = oneLine(q.question, 400);
    if (!key || question.length === 0) continue;
    const label = oneLine(q.label, 80) || key.replace(/_/g, ' ');
    questions.push({
      key,
      label,
      question,
      reason: oneLine(q.reason, 400),
      answerType: 'text',
      options: [],
      // Scope is decided by the conversation, never by the model.
      saveTarget: opts.scope === 'campaign' ? 'campaign_context' : 'profile_fact',
      saveKind: opts.scope === 'campaign' ? q.kind : 'career_preference',
      blocking: false,
      generatedBy: 'ai',
    });
  }

  const grounding = new GroundingIndex(opts.userText);
  const proposals: Proposal[] = [];
  let dropped = 0;
  for (const p of out.proposedContext) {
    const statement = oneLine(p.statement, 500);
    const evidence = oneLine(p.evidence, 1000);
    const confidence = clampConfidence(p.confidence);
    if (!statement || confidence === null || evidence.length < 3 || !grounding.has(evidence)) {
      dropped++;
      continue;
    }
    if (proposals.length >= MAX_PROPOSALS_PER_TURN) break;
    if (proposals.some((x) => x.statement.toLowerCase() === statement.toLowerCase())) continue;
    proposals.push({ statement, kind: p.kind, evidence, confidence });
  }

  const references: SanitizedTurn['references'] = [];
  for (const r of out.references) {
    const type = opts.referenceable.get(r.id);
    if (type && type === r.type && !references.some((x) => x.id === r.id)) {
      references.push({ type, id: r.id });
    }
  }

  return {
    reply,
    objective: oneLine(out.objective, 300),
    intent: out.intent,
    aiGaps: out.missingInformation
      .map((g) => ({
        key: toKey(g.key) ?? 'other',
        description: oneLine(g.description, 300),
        blocking: g.blocking,
      }))
      .filter((g) => g.description.length > 0)
      .slice(0, 10),
    questions,
    proposals,
    references: references.slice(0, 20),
    droppedProposals: dropped,
  };
}
