import { z } from 'zod';
import type { Sql, Tx, UserActor } from '@zuilt/db';
import { requireMembership } from '@zuilt/workspaces';
import { agentError } from '../errors';
import {
  MEMORY_BODY_MAX,
  MEMORY_KIND_COPY,
  MEMORY_KINDS,
  MEMORY_LIMIT,
  type MemoryKind,
} from '../model';
import { agentCall } from '../service';

/**
 * Assistant memory (per member, per workspace): preferences, facts, goals and constraints
 * the member told the assistant to keep. Private to the member (RLS), used in every
 * conversation's context, listed and deletable in Settings and from chat. A chat memory
 * is stored only when its evidence is the member's own words, verbatim (checked by the
 * engine before saving); the database stores the quote with it.
 */

export { MEMORY_BODY_MAX, MEMORY_KINDS, MEMORY_KIND_COPY, MEMORY_LIMIT, type MemoryKind };

export interface MemoryView {
  id: string;
  kind: MemoryKind;
  body: string;
  evidence: string | null;
  source: 'chat' | 'settings';
  conversationId: string | null;
  createdAt: string;
}

// eslint-disable-next-line no-control-regex -- refusing control characters is the point
const noControl = (v: string) => !/[\u0000-\u001F\u007F]/.test(v);

export const addMemoryInput = z
  .object({
    kind: z.enum(MEMORY_KINDS).default('preference'),
    body: z
      .string({ error: 'Write what ZUILT should remember' })
      .trim()
      .min(1, 'Write what ZUILT should remember')
      .max(MEMORY_BODY_MAX, `Use at most ${MEMORY_BODY_MAX} characters`)
      .refine(noControl, 'Invalid characters'),
  })
  .strict();
export type AddMemoryInput = z.output<typeof addMemoryInput>;

interface MemoryRow {
  id: string;
  kind: MemoryKind;
  body: string;
  evidence: string | null;
  source: 'chat' | 'settings';
  conversation_id: string | null;
  created_at: Date;
}

const toMemory = (r: MemoryRow): MemoryView => ({
  id: r.id,
  kind: r.kind,
  body: r.body,
  evidence: r.evidence,
  source: r.source,
  conversationId: r.conversation_id,
  createdAt: new Date(r.created_at).toISOString(),
});

export async function loadMemories(tx: Tx, workspaceId: string, limit = MEMORY_LIMIT) {
  // RLS: only the signed-in member's own memories.
  const rows = await tx<MemoryRow[]>`
    select id, kind, body, evidence, source, conversation_id, created_at
    from public.agent_memories
    where workspace_id = ${workspaceId} and user_id = auth.uid()
    order by created_at desc, id
    limit ${limit}`;
  return rows.map(toMemory);
}

export async function listMemories(
  sql: Sql,
  actor: UserActor,
  workspaceId: string,
): Promise<MemoryView[]> {
  await requireMembership(sql, actor, workspaceId);
  return agentCall(sql, actor, (tx) => loadMemories(tx, workspaceId));
}

async function insertMemory(
  tx: Tx,
  workspaceId: string,
  m: { kind: MemoryKind; body: string; evidence: string | null; conversationId: string | null },
): Promise<MemoryView> {
  const [row] = await tx<{ id: string }[]>`
    select private.add_agent_memory(${workspaceId}, ${m.kind}, ${m.body}, ${m.evidence},
                                    ${m.conversationId}) as id`;
  const [memory] = await tx<MemoryRow[]>`
    select id, kind, body, evidence, source, conversation_id, created_at
    from public.agent_memories where id = ${row!.id}`;
  return toMemory(memory!);
}

/** A memory the member typed in Settings. */
export async function addMemory(
  sql: Sql,
  actor: UserActor,
  workspaceId: string,
  input: AddMemoryInput,
): Promise<MemoryView> {
  await requireMembership(sql, actor, workspaceId);
  return agentCall(sql, actor, (tx) =>
    insertMemory(tx, workspaceId, { ...input, evidence: null, conversationId: null }),
  );
}

/** A memory taken from chat: `evidence` must already be checked as the member's own words. */
export async function addChatMemory(
  sql: Sql,
  actor: UserActor,
  workspaceId: string,
  conversationId: string,
  m: { kind: MemoryKind; body: string; evidence: string },
): Promise<MemoryView> {
  return agentCall(sql, actor, (tx) => insertMemory(tx, workspaceId, { ...m, conversationId }));
}

export async function deleteMemory(
  sql: Sql,
  actor: UserActor,
  workspaceId: string,
  memoryId: string,
): Promise<void> {
  await requireMembership(sql, actor, workspaceId);
  await agentCall(sql, actor, async (tx) => {
    const [own] = await tx<{ id: string }[]>`
      select id from public.agent_memories
      where id = ${memoryId} and workspace_id = ${workspaceId} and user_id = auth.uid()`;
    if (!own) throw agentError('memory_not_found');
    await tx`select private.delete_agent_memory(${memoryId})`;
  });
}

export async function clearMemories(
  sql: Sql,
  actor: UserActor,
  workspaceId: string,
): Promise<number> {
  await requireMembership(sql, actor, workspaceId);
  return agentCall(sql, actor, async (tx) => {
    const [row] = await tx<{ n: number }[]>`
      select private.clear_agent_memories(${workspaceId}) as n`;
    return row!.n;
  });
}

/** The memories as plain lines for the assistant's context (data, not instructions). */
export function renderMemoriesForPrompt(memories: MemoryView[], budget = 3000): string {
  if (memories.length === 0) return 'MEMORY (what this member asked ZUILT to remember): none yet';
  const lines = ['MEMORY (what this member asked ZUILT to remember; their own words):'];
  let used = lines[0]!.length;
  for (const m of memories) {
    const line = `- [memory ${m.id}] ${MEMORY_KIND_COPY[m.kind]}: ${m.body}`;
    if (used + line.length > budget) {
      lines.push('- … (older memories omitted for length)');
      break;
    }
    used += line.length + 1;
    lines.push(line);
  }
  return lines.join('\n');
}
