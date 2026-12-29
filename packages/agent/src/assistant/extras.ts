import type { Sql, UserActor } from '@zuilt/db';
import { agentCall } from '../service';
import { loadConversationActions, type ActionView } from './actions';
import type { MemoryView } from './memory';

/** What the chat shows besides messages: confirm cards and memories saved in this thread. */
export interface ConversationExtras {
  actions: ActionView[];
  /** Memories saved from this conversation that still exist (deleted ones show as forgotten). */
  memories: MemoryView[];
}

export async function getConversationExtras(
  sql: Sql,
  actor: UserActor,
  conversationId: string,
): Promise<ConversationExtras> {
  return agentCall(sql, actor, async (tx) => {
    const actions = await loadConversationActions(tx, conversationId);
    const rows = await tx<
      {
        id: string;
        kind: MemoryView['kind'];
        body: string;
        evidence: string | null;
        source: MemoryView['source'];
        conversation_id: string | null;
        created_at: Date;
      }[]
    >`select id, kind, body, evidence, source, conversation_id, created_at
      from public.agent_memories
      where conversation_id = ${conversationId} and user_id = auth.uid()
      order by created_at`;
    return {
      actions,
      memories: rows.map((r) => ({
        id: r.id,
        kind: r.kind,
        body: r.body,
        evidence: r.evidence,
        source: r.source,
        conversationId: r.conversation_id,
        createdAt: new Date(r.created_at).toISOString(),
      })),
    };
  });
}
