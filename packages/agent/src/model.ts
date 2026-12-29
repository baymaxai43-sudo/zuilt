/**
 * Central agent vocabulary (spec §4.4, §6, §10). Client-safe: no server imports.
 * The database (20261227000000_central_agent.sql) enforces the same rules.
 */

export const MESSAGE_ROLES = ['user', 'assistant'] as const;
export type MessageRole = (typeof MESSAGE_ROLES)[number];

/** text = the user's message; reply = written by the AI; notice = written by rules/the system. */
export const MESSAGE_KINDS = ['text', 'reply', 'notice'] as const;
export type MessageKind = (typeof MESSAGE_KINDS)[number];

export const MESSAGE_AUTHORS = ['user', 'ai', 'rules', 'system'] as const;
export type MessageAuthor = (typeof MESSAGE_AUTHORS)[number];

/** Where an answer to a clarification question is saved. Always the conversation's own scope. */
export const SAVE_TARGETS = ['campaign_context', 'campaign_cv', 'profile_fact'] as const;
export type SaveTarget = (typeof SAVE_TARGETS)[number];

export const PROFILE_ANSWER_CATEGORIES = ['name', 'headline', 'career_preference'] as const;
export type ProfileAnswerCategory = (typeof PROFILE_ANSWER_CATEGORIES)[number];

export const CLARIFICATION_STATUSES = ['open', 'answered', 'dismissed'] as const;
export type ClarificationStatus = (typeof CLARIFICATION_STATUSES)[number];

export type ConversationScope = { type: 'workspace' } | { type: 'campaign'; campaignId: string };

export const MESSAGE_MAX_CHARS = 4000;
export const ANSWER_MAX_CHARS = 2000;
export const CONVERSATION_TITLE_MAX = 120;

/**
 * Rate limits on AI-backed turns, enforced by private.begin_ai_call (mirrored here
 * for messages and docs only; the database is authoritative).
 */
export const AGENT_RATE_LIMITS = {
  perUserPerMinute: 6,
  perUserPerDay: 100,
  perWorkspacePerDay: 500,
} as const;

/** Limits on data-changing assistant actions (private.propose_agent_action; DB authoritative). */
export const AGENT_ACTION_LIMITS = {
  perUserPerHour: 20,
  perWorkspacePerDay: 100,
  openPerConversation: 10,
  expiresAfterHours: 24,
} as const;

/** Most clarification questions asked at once (blocking ones first). */
export const MAX_QUESTIONS_PER_TURN = 3;
/** Most unverified suggestions stored from one reply. */
export const MAX_PROPOSALS_PER_TURN = 5;

export const SAVE_TARGET_COPY: Record<SaveTarget, string> = {
  campaign_context: 'campaign context',
  campaign_cv: 'the campaign’s CV selection',
  profile_fact: 'your professional profile',
};

/** User-facing statement for when the AI provider has no key. Never names the vendor. */
export const AI_NOT_CONFIGURED_COPY =
  'The assistant’s AI is not configured on this deployment yet, so it cannot write a reply. ' +
  'The checks below come from ZUILT’s own rules, not from the AI.';

// ---------------------------------------------------------------------------
// Personal assistant (memory, actions) — client-safe vocabulary
// ---------------------------------------------------------------------------

export const MEMORY_KINDS = ['preference', 'fact', 'goal', 'constraint'] as const;
export type MemoryKind = (typeof MEMORY_KINDS)[number];

export const MEMORY_KIND_COPY: Record<MemoryKind, string> = {
  preference: 'Preference',
  fact: 'About you',
  goal: 'Goal',
  constraint: 'Constraint',
};

export const MEMORY_LIMIT = 200;
export const MEMORY_BODY_MAX = 500;
