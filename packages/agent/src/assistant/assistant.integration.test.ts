/**
 * Personal-assistant agent: database integration tests against a real Postgres
 * (TEST_DATABASE_URL, a THROWAWAY server; the suite creates and drops its own database).
 * The AI provider is the TEST-ONLY scripted stand-in (no live model).
 *
 * Covers: grants and RLS for agent_memories / agent_actions; memory CRUD and privacy;
 * `remember` grounding; the confirm flow (propose → confirm once → execute → audit;
 * cancel; expiry; other members); Autopilot vs Ask first (decided in SQL, setter demoted,
 * ineligible tools still ask); the conversation's context boundary; reply grounding;
 * grounded drafts and follow-ups through M10 follow-ups (M9 approvals); streaming events, the
 * non-streaming fallback and server-side cancel; action and per-turn rate limits; thread
 * summaries; the briefing.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { TestOnlyScriptedAiProvider, type ScriptedReply } from '@zuilt/ai/testing';
import type { AiToolCall, GenerateRequest } from '@zuilt/ai';
import { listApplications, listApprovals } from '@zuilt/applications';
import {
  automationInput,
  createCampaign,
  createCampaignInput,
  listCampaigns,
  setCampaignAutomation,
} from '@zuilt/campaigns';
import { withUserContext, type Sql } from '@zuilt/db';
import { createTestDatabase, insertAuthUser, type TestDatabase } from '@zuilt/db/testing';
import { addFact } from '@zuilt/identity';
import {
  acceptInvitation,
  changeMemberRole,
  createInvitation,
  createWorkspace,
} from '@zuilt/workspaces';
import {
  appendMessage,
  createConversation,
  deleteConversation,
  getConversationDetail,
} from '../service';
import { reportToCampaignChat } from './chat-campaign';
import { cancelAction, confirmAction, getAction, type ActionView } from './actions';
import { buildBriefing } from './briefing';
import { runAssistantTurn, type AssistantEvent, ASSISTANT_LIMITS } from './engine';
import { getConversationExtras } from './extras';
import { addMemory, clearMemories, deleteMemory, listMemories } from './memory';
import { TurnRegistry } from './turns';

const baseUrl = process.env.TEST_DATABASE_URL;
type Actor = { userId: string; email: string };

const call = (name: string, args: Record<string, unknown>): AiToolCall => ({ name, args });
const lastIsTool = (r: GenerateRequest) => r.messages.at(-1)?.role === 'tool';
const toolResults = (r: GenerateRequest) =>
  r.messages.filter((m) => m.role === 'tool').map((m) => JSON.parse(m.content));

describe.skipIf(!baseUrl)('personal assistant (TEST_DATABASE_URL)', () => {
  let db: TestDatabase;
  let sql: Sql;
  let owner: Actor;
  let admin: Actor;
  let member: Actor;
  let outsider: Actor;
  let ws: string;
  let otherWs: string;
  let seq = 0;

  const actor = (u: { id: string; email: string }): Actor => ({ userId: u.id, email: u.email });

  /**
   * Scripted AI: drafts (structured output) get a grounded cover letter / follow-up that
   * cites the Paystack fact; assistant rounds follow `plan`.
   */
  const ai = (
    plan: (r: GenerateRequest, i: number) => ScriptedReply,
    options: ConstructorParameters<typeof TestOnlyScriptedAiProvider>[2] = {},
  ) =>
    new TestOnlyScriptedAiProvider(
      (request, i) => {
        if (request.responseSchema) {
          const prompt = request.messages[1]!.content;
          const ref = /\[(S\d+)\] \(experience/.exec(prompt)?.[1] ?? 'S1';
          return {
            data: {
              paragraphs: [
                { text: 'I am following up on the Frontend Engineer role at Acme.', refs: [] },
                { text: 'At Paystack I built the merchant dashboard in React.', refs: [ref] },
              ],
            },
          };
        }
        return plan(request, i);
      },
      true,
      options,
    );

  const newCampaign = (a: Actor, over: Record<string, unknown> = {}) =>
    createCampaign(
      sql,
      a,
      ws,
      createCampaignInput.parse({
        name: `Campaign ${++seq}`,
        targetRole: 'Frontend Developer',
        targetLocation: 'Lagos',
        requiredSkills: ['React'],
        ...over,
      }),
    );

  async function insertOpportunity(campaignId: string, workspaceId = ws) {
    const n = ++seq;
    const url = `https://jobs.acme.com/${n}`;
    const [row] = await sql<{ id: string }[]>`
      insert into public.opportunities (
        workspace_id, campaign_id, title, company, location, description, required_skills,
        application_url, source_url, source_host, source_provider, retrieved_via, verification,
        fetched_at, url_key, fingerprint
      ) values (
        ${workspaceId}, ${campaignId}, 'Frontend Engineer', 'Acme', 'Lagos',
        'Acme builds payments with React.', ${['React']},
        ${url}, ${url}, 'jobs.acme.com', 'serper', 'listing_page', 'verified', now(),
        ${`jobs.acme.com/${n}`}, ${`frontend engineer|acme|${n}`}
      ) returning id`;
    return row!.id;
  }

  const auditCount = async (action: string, targetId: string) =>
    (
      await sql<{ n: number }[]>`
        select count(*)::int as n from public.audit_logs
        where action = ${action} and target_id = ${targetId}`
    )[0]!.n;

  const turn = (
    a: Actor,
    provider: TestOnlyScriptedAiProvider,
    conversationId: string,
    content: string,
    extra: { events?: AssistantEvent[]; signal?: AbortSignal; registry?: TurnRegistry } = {},
  ) =>
    runAssistantTurn(
      { sql, actor: a, ai: provider, ...(extra.registry ? { registry: extra.registry } : {}) },
      ws,
      conversationId,
      content,
      { emit: (e) => extra.events?.push(e), signal: extra.signal },
    );

  beforeAll(async () => {
    db = await createTestDatabase(baseUrl!, 'assistant');
    // This suite covers Ask first and explicit Autopilot; new campaigns start on Autopilot
    // (phase 5), which has its own suite.
    await db.sql`alter table public.campaigns disable trigger campaigns_autopilot_default`;
    sql = db.sql;
    owner = actor(await insertAuthUser(sql, { email: 'owner@pa.test', displayName: 'Ada' }));
    admin = actor(await insertAuthUser(sql, { email: 'admin@pa.test' }));
    member = actor(await insertAuthUser(sql, { email: 'member@pa.test' }));
    outsider = actor(await insertAuthUser(sql, { email: 'outsider@pa.test' }));
    ws = (await createWorkspace(sql, owner, { name: 'Ada' })).workspaceId;
    otherWs = (await createWorkspace(sql, outsider, { name: 'Other' })).workspaceId;
    for (const [who, role] of [
      [admin, 'admin'],
      [member, 'member'],
    ] as const) {
      const inv = await createInvitation(sql, owner, ws, { email: who.email, role });
      await acceptInvitation(sql, who, { token: inv.token });
    }
    await addFact(sql, owner, ws, { category: 'name', value: { fullName: 'Ada Obi' } } as never);
    await addFact(sql, owner, ws, { category: 'skill', value: { name: 'React' } } as never);
    await addFact(sql, owner, ws, {
      category: 'experience',
      value: {
        title: 'Frontend Developer',
        organization: 'Paystack',
        description: 'Built the merchant dashboard in React.',
      },
    } as never);
  }, 60_000);

  afterAll(async () => {
    await db?.drop();
  });

  // Fresh rate-limit windows for every test.
  beforeEach(async () => {
    if (!sql) return;
    await sql`update public.ai_usage_events set created_at = now() - interval '2 days'`;
    await sql`update public.agent_actions set created_at = now() - interval '2 days'
              where status <> 'proposed'`;
  });

  it('grants: memories and actions are read-only to members, RLS on, operations granted', async () => {
    for (const table of ['agent_memories', 'agent_actions']) {
      await expect(
        withUserContext(sql, owner, (tx) => tx.unsafe(`delete from public.${table}`)),
      ).rejects.toMatchObject({ code: '42501' });
      await expect(
        withUserContext(sql, owner, (tx) =>
          tx.unsafe(`update public.${table} set workspace_id = workspace_id`),
        ),
      ).rejects.toMatchObject({ code: '42501' });
    }
    await expect(
      withUserContext(
        sql,
        owner,
        (tx) => tx`insert into public.agent_memories (workspace_id, user_id, kind, body, source)
                   values (${ws}, ${owner.userId}, 'fact', 'x', 'settings')`,
      ),
    ).rejects.toMatchObject({ code: '42501' });
    const rows = await sql<{ fn: string; anon: boolean; authenticated: boolean }[]>`
      select p.oid::regprocedure::text as fn,
             has_function_privilege('anon', p.oid, 'execute') as anon,
             has_function_privilege('authenticated', p.oid, 'execute') as authenticated
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'private'`;
    const byName = new Map(rows.map((r) => [r.fn.split('(')[0], r]));
    for (const op of [
      'add_agent_memory',
      'delete_agent_memory',
      'clear_agent_memories',
      'propose_agent_action',
      'confirm_agent_action',
      'cancel_agent_action',
      'finish_agent_action',
      'set_agent_conversation_summary',
    ]) {
      expect(byName.get(`private.${op}`), op).toMatchObject({ anon: false, authenticated: true });
    }
    for (const internal of ['lock_agent_action', 'agent_action_autopilot_eligible']) {
      expect(byName.get(`private.${internal}`), internal).toMatchObject({
        anon: false,
        authenticated: false,
      });
    }
    const noRls = await sql`
      select relname from pg_class
      where relnamespace = 'public'::regnamespace and relkind = 'r' and not relrowsecurity`;
    expect(noRls).toEqual([]);
  });

  it('memory: add, dedupe, list, delete, clear — private to the member', async () => {
    const a = await addMemory(sql, owner, ws, { kind: 'preference', body: 'Remote roles only' });
    expect(a).toMatchObject({ kind: 'preference', source: 'settings', evidence: null });
    const again = await addMemory(sql, owner, ws, {
      kind: 'preference',
      body: '  remote   roles ONLY ',
    });
    expect(again.id).toBe(a.id); // case/space-insensitive duplicate
    const b = await addMemory(sql, owner, ws, { kind: 'goal', body: 'Senior role by June' });
    expect((await listMemories(sql, owner, ws)).map((m) => m.id).sort()).toEqual(
      [a.id, b.id].sort(),
    );
    // Other members and outsiders see nothing and cannot delete.
    expect(await listMemories(sql, member, ws)).toEqual([]);
    await expect(deleteMemory(sql, member, ws, a.id)).rejects.toMatchObject({ httpStatus: 404 });
    await expect(listMemories(sql, outsider, ws)).rejects.toMatchObject({ httpStatus: 404 });
    expect(
      await withUserContext(sql, member, (tx) => tx`select id from public.agent_memories`),
    ).toEqual([]);
    expect(await auditCount('agent.memory_added', a.id)).toBe(1);
    const audit = await sql<{ metadata: Record<string, unknown> }[]>`
      select metadata from public.audit_logs where action = 'agent.memory_added' and target_id = ${a.id}`;
    expect(JSON.stringify(audit[0]!.metadata)).not.toContain('Remote'); // never the content

    await deleteMemory(sql, owner, ws, a.id);
    expect((await listMemories(sql, owner, ws)).map((m) => m.id)).toEqual([b.id]);
    await expect(deleteMemory(sql, owner, ws, a.id)).rejects.toMatchObject({ httpStatus: 404 });
    expect(await clearMemories(sql, owner, ws)).toBe(1);
    expect(await listMemories(sql, owner, ws)).toEqual([]);
  });

  it('remember: saves the member’s own words, refuses invented evidence, and uses memory as context', async () => {
    const c = await createConversation(sql, owner, ws, {});
    const provider = ai((r) => {
      if (lastIsTool(r)) return { text: 'Noted.' };
      return {
        toolCalls: [
          call('remember', {
            statement: 'Prefers fintech companies',
            kind: 'preference',
            evidence: 'I prefer fintech',
          }),
          call('remember', {
            statement: 'Has 10 years of Go experience',
            kind: 'fact',
            evidence: 'ten years of Go',
          }),
        ],
      };
    });
    const events: AssistantEvent[] = [];
    await turn(owner, provider, c.id, 'Just so you know, I prefer fintech and hybrid work.', {
      events,
    });
    const results = toolResults(provider.requests.at(-1)!);
    expect(results[0]).toMatchObject({ status: 'remembered' });
    expect(results[1]).toMatchObject({ error: 'evidence_not_from_member' });
    const memories = await listMemories(sql, owner, ws);
    expect(memories).toMatchObject([
      { body: 'Prefers fintech companies', evidence: 'I prefer fintech', source: 'chat' },
    ]);
    expect(events.filter((e) => e.type === 'memory')).toHaveLength(1);
    const extras = await getConversationExtras(sql, owner, c.id);
    expect(extras.memories.map((m) => m.id)).toEqual([memories[0]!.id]);

    // The next turn has the memory in its context.
    const next = ai(() => ({ text: 'Looking at fintech roles.' }));
    await turn(owner, next, c.id, 'What should I aim for?');
    const prompt = next.requests[0]!.messages.map((m) => m.content).join('\n');
    expect(prompt).toContain('Prefers fintech companies');
    expect(prompt).toContain('MEMORY');
    await clearMemories(sql, owner, ws);
  });

  it('campaign = chat: create_campaign runs at once, links the chat, starts a search and is audited', async () => {
    const c = await createConversation(sql, owner, ws, {});
    const provider = ai((r) =>
      lastIsTool(r)
        ? { text: 'Set up your search — searching now.' }
        : {
            toolCalls: [
              call('create_campaign', {
                name: 'Fintech frontend',
                targetRole: 'Frontend Engineer',
                targetLocation: 'Lagos',
                automation: { mode: 'full' }, // ignored: automation is never set by the assistant
              }),
            ],
          },
    );
    const events: AssistantEvent[] = [];
    const result = await turn(owner, provider, c.id, 'Find me fintech frontend roles in Lagos', {
      events,
    });
    expect(result.outcome.status).toBe('replied');
    const toolResult = toolResults(provider.requests.at(-1)!)[0];
    expect(toolResult).toMatchObject({ status: 'done' });
    const action = (events.find((e) => e.type === 'action') as { action: ActionView }).action;
    expect(action).toMatchObject({
      tool: 'create_campaign',
      status: 'succeeded',
      authorization: 'autopilot',
    });
    expect(action.outcome).toContain('Fintech frontend');
    expect(action.outcome).toContain('searching now');
    const created = (await listCampaigns(sql, owner, ws)).find(
      (x) => x.name === 'Fintech frontend',
    )!;
    expect(created.automation.mode).toBe('approval_required'); // set only by owner/admin settings
    const [conv] = await sql<{ campaign_id: string | null }[]>`
      select campaign_id from public.agent_conversations where id = ${c.id}`;
    expect(conv!.campaign_id).toBe(created.id);
    const [run] = await sql<{ n: number }[]>`
      select count(*)::int as n from public.opportunity_discovery_runs where campaign_id = ${created.id}`;
    expect(run!.n).toBe(1);
    expect(await auditCount('agent.action_chat_campaign', action.id)).toBe(1);
    expect(await auditCount('agent.action_succeeded', action.id)).toBe(1);
    expect(await auditCount('agent_conversation.campaign_linked', c.id)).toBe(1);

    // The same name in a new chat gets a numbered name; one campaign per chat.
    const c2 = await createConversation(sql, owner, ws, {});
    const again = ai((r) =>
      lastIsTool(r)
        ? { text: 'Done.' }
        : {
            toolCalls: [
              call('create_campaign', {
                name: 'Fintech frontend',
                targetRole: 'Frontend Engineer',
              }),
              call('create_campaign', { name: 'Second', targetRole: 'Designer' }),
            ],
          },
    );
    await turn(owner, again, c2.id, 'Fintech frontend again, and designers too');
    const results = toolResults(again.requests.at(-1)!);
    expect(results[0]).toMatchObject({ status: 'done' });
    expect(results[1]).toMatchObject({ error: 'conversation_has_campaign' });
    const names = (await listCampaigns(sql, owner, ws)).map((x) => x.name);
    expect(names).toContain('Fintech frontend (2)');
    expect(names).not.toContain('Second');
    // No location in the chat and none on the CV: the search waits and asks once.
    expect(String(results[0].outcome)).toContain('where do you want to work');
    const second = await getConversationDetail(sql, owner, ws, c2.id);
    expect(second.conversation.campaign?.name).toBe('Fintech frontend (2)');

    // Linking is the chat owner's and only once.
    await expect(
      withUserContext(
        sql,
        owner,
        (tx) =>
          tx`select private.link_agent_conversation_campaign(${c.id}, ${second.conversation.campaign!.id})`,
      ),
    ).rejects.toMatchObject({ message: 'conversation_has_campaign' });
    const c3 = await createConversation(sql, owner, ws, {});
    await expect(
      withUserContext(
        sql,
        owner,
        (tx) => tx`select private.link_agent_conversation_campaign(${c3.id}, ${created.id})`,
      ),
    ).rejects.toMatchObject({ message: 'campaign_already_linked' });
    await expect(
      withUserContext(
        sql,
        member,
        (tx) => tx`select private.link_agent_conversation_campaign(${c3.id}, ${created.id})`,
      ),
    ).rejects.toMatchObject({ message: 'conversation_not_found' });
  });

  it('chat campaign: tweaks, search now and pause/resume run on the chat’s own campaign', async () => {
    const campaign = await newCampaign(owner);
    const c = await createConversation(sql, owner, ws, { campaignId: campaign.id });
    const provider = ai((r) =>
      lastIsTool(r)
        ? { text: 'Updated and paused.' }
        : {
            toolCalls: [
              call('update_campaign', { instructions: 'Fintech only' }),
              call('run_campaign', {}),
              call('set_campaign_status', { change: 'pause' }),
            ],
          },
    );
    const events: AssistantEvent[] = [];
    await turn(owner, provider, c.id, 'Fintech only, search again, then pause', { events });
    const actions = events
      .filter((e): e is Extract<AssistantEvent, { type: 'action' }> => e.type === 'action')
      .map((e) => e.action);
    expect(actions.map((x) => [x.tool, x.status, x.authorization])).toEqual([
      ['update_campaign', 'succeeded', 'autopilot'],
      ['run_campaign', 'succeeded', 'autopilot'],
      ['set_campaign_status', 'succeeded', 'autopilot'],
    ]);
    expect(actions[1]!.outcome).toContain('searching now');
    const [row] = await sql<{ status: string; instructions: string }[]>`
      select status, instructions from public.campaigns where id = ${campaign.id}`;
    expect(row).toMatchObject({ status: 'paused', instructions: 'Fintech only' });
    const resume = ai((r) =>
      lastIsTool(r)
        ? { text: 'Resumed.' }
        : { toolCalls: [call('set_campaign_status', { change: 'resume' })] },
    );
    await turn(owner, resume, c.id, 'Resume it');
    const [after] = await sql<{ status: string }[]>`
      select status from public.campaigns where id = ${campaign.id}`;
    expect(after!.status).toBe('active');
  });

  it('reports background search results in the campaign’s chat; deleting the chat pauses its search', async () => {
    const campaign = await newCampaign(owner);
    expect(await reportToCampaignChat(sql, owner, campaign.id, 'Found 2 new openings.')).toBeNull();
    const c = await createConversation(sql, owner, ws, { campaignId: campaign.id });
    const id = await reportToCampaignChat(sql, owner, campaign.id, 'Found 2 new openings.', {
      discovery: { new: 2 },
    });
    expect(id).toBeTruthy();
    const detail = await getConversationDetail(sql, owner, ws, c.id);
    expect(detail.messages.at(-1)).toMatchObject({
      kind: 'notice',
      content: 'Found 2 new openings.',
      payload: { report: true, discovery: { new: 2 } },
    });
    // Another member's chat is never written to.
    expect(await reportToCampaignChat(sql, member, campaign.id, 'x')).toBeNull();

    await deleteConversation(sql, owner, ws, c.id);
    const [row] = await sql<{ status: string }[]>`
      select status from public.campaigns where id = ${campaign.id}`;
    expect(row!.status).toBe('paused');
  });

  it('ask first: a proposal waits for confirmation, runs once on confirm, and is audited', async () => {
    const memory = await addMemory(sql, owner, ws, {
      kind: 'fact',
      body: 'Temporary note',
    } as never);
    const c = await createConversation(sql, owner, ws, {});
    const provider = ai((r) =>
      lastIsTool(r)
        ? { text: 'I can forget that — confirm the card below.' }
        : { toolCalls: [call('forget_memory', { memoryId: memory.id })] },
    );
    const events: AssistantEvent[] = [];
    const result = await turn(owner, provider, c.id, 'Forget the temporary note', { events });
    expect(result.outcome.status).toBe('replied');
    expect((await listMemories(sql, owner, ws)).map((m) => m.id)).toContain(memory.id);
    const toolResult = toolResults(provider.requests.at(-1)!)[0];
    expect(toolResult).toMatchObject({ status: 'awaiting_confirmation' });
    const proposed = events.find((e) => e.type === 'action');
    expect(proposed).toMatchObject({
      action: { tool: 'forget_memory', status: 'proposed', authorization: null },
    });
    const actionId = (proposed as { action: { id: string } }).action.id;
    const detail = await getConversationDetail(sql, owner, ws, c.id);
    expect(detail.messages.at(-1)!.payload.actionIds).toEqual([actionId]);

    // Another member cannot see or confirm it.
    await expect(
      confirmAction({ sql, actor: member, ai: provider }, ws, actionId),
    ).rejects.toMatchObject({ httpStatus: 404 });

    const done = await confirmAction({ sql, actor: owner, ai: provider }, ws, actionId);
    expect(done).toMatchObject({ status: 'succeeded', authorization: 'user_confirmed' });
    expect((await listMemories(sql, owner, ws)).map((m) => m.id)).not.toContain(memory.id);
    await expect(
      confirmAction({ sql, actor: owner, ai: provider }, ws, actionId),
    ).rejects.toMatchObject({ httpStatus: 409 });
    for (const action of [
      'agent.action_proposed',
      'agent.action_confirmed',
      'agent.action_succeeded',
    ]) {
      expect(await auditCount(action, actionId), action).toBe(1);
    }
    const after = await getConversationDetail(sql, owner, ws, c.id);
    expect(after.messages.at(-1)).toMatchObject({ kind: 'notice', payload: { actionId } });
  });

  it('cancel and expiry: cancelled or stale proposals never run', async () => {
    const campaign = await newCampaign(owner);
    const m1 = await addMemory(sql, owner, ws, { kind: 'fact', body: 'Keep one' } as never);
    const m2 = await addMemory(sql, owner, ws, { kind: 'fact', body: 'Keep two' } as never);
    // A campaign chat can still act on things that belong to no campaign.
    const c = await createConversation(sql, owner, ws, { campaignId: campaign.id });
    const provider = ai((r) =>
      lastIsTool(r)
        ? { text: 'Proposed.' }
        : {
            toolCalls: [
              call('forget_memory', { memoryId: m1.id }),
              call('forget_memory', { memoryId: m2.id }),
            ],
          },
    );
    const events: AssistantEvent[] = [];
    await turn(owner, provider, c.id, 'Forget both notes', { events });
    const [first, second] = events
      .filter((e): e is Extract<AssistantEvent, { type: 'action' }> => e.type === 'action')
      .map((e) => e.action);
    expect(first!.summary).toContain('Keep one');

    const cancelled = await cancelAction(sql, owner, ws, first!.id);
    expect(cancelled.status).toBe('cancelled');
    await expect(
      confirmAction({ sql, actor: owner, ai: provider }, ws, first!.id),
    ).rejects.toMatchObject({ httpStatus: 409 });

    await sql`update public.agent_actions set created_at = now() - interval '25 hours'
              where id = ${second!.id}`;
    expect((await getAction(sql, owner, ws, second!.id)).status).toBe('expired');
    await expect(
      confirmAction({ sql, actor: owner, ai: provider }, ws, second!.id),
    ).rejects.toMatchObject({ httpStatus: 409, details: { reason: 'action_expired' } });
    const [row] = await sql<{ status: string }[]>`
      select status from public.agent_actions where id = ${second!.id}`;
    expect(row!.status).toBe('expired');
    const ids = (await listMemories(sql, owner, ws)).map((m) => m.id);
    expect(ids).toEqual(expect.arrayContaining([m1.id, m2.id]));
    await clearMemories(sql, owner, ws);
  });

  it('Autopilot: in-app work on an Autopilot campaign runs without asking, still audited; ineligible tools and a demoted setter ask', async () => {
    const campaign = await newCampaign(owner);
    await setCampaignAutomation(
      sql,
      admin,
      ws,
      campaign.id,
      automationInput.parse({ mode: 'full' }),
    );
    const opp = await insertOpportunity(campaign.id);
    const c = await createConversation(sql, owner, ws, { campaignId: campaign.id });
    const events: AssistantEvent[] = [];
    const provider = ai((r) =>
      lastIsTool(r)
        ? { text: 'Started it.' }
        : {
            toolCalls: [
              call('start_application', { opportunityId: opp }),
              call('update_campaign', { instructions: 'Fintech only' }),
            ],
          },
    );
    await turn(owner, provider, c.id, 'Start the Acme application and note fintech only', {
      events,
    });
    const actions = events
      .filter((e): e is Extract<AssistantEvent, { type: 'action' }> => e.type === 'action')
      .map((e) => e.action);
    expect(actions[0]).toMatchObject({
      tool: 'start_application',
      status: 'succeeded',
      authorization: 'autopilot',
      automationMode: 'full',
    });
    // The chat's own campaign settings never need a confirm card.
    expect(actions[1]).toMatchObject({ tool: 'update_campaign', status: 'succeeded' });
    expect(toolResults(provider.requests.at(-1)!)[0]).toMatchObject({
      status: 'done_on_autopilot',
    });
    expect(await auditCount('agent.action_autopilot', actions[0]!.id)).toBe(1);
    expect(await auditCount('agent.action_succeeded', actions[0]!.id)).toBe(1);
    const apps = await listApplications(sql, owner, ws, { campaignId: campaign.id });
    expect(apps.map((a) => a.opportunity.id)).toEqual([opp]);

    // The admin who enabled Autopilot is demoted: the next action asks again.
    await changeMemberRole(sql, owner, ws, admin.userId, { role: 'member' });
    const appId = apps[0]!.id;
    const ask = ai((r) =>
      lastIsTool(r)
        ? { text: 'Proposed.' }
        : { toolCalls: [call('update_application', { applicationId: appId, notes: 'Called HR' })] },
    );
    const more: AssistantEvent[] = [];
    await turn(owner, ask, c.id, 'Add a note that I called HR', { events: more });
    expect(more.find((e) => e.type === 'action')).toMatchObject({
      action: { status: 'proposed', authorization: null },
    });
    await changeMemberRole(sql, owner, ws, admin.userId, { role: 'admin' });
  });

  it('context boundary: a campaign conversation cannot read or act on another campaign', async () => {
    const mine = await newCampaign(owner);
    const other = await newCampaign(owner);
    const otherOpp = await insertOpportunity(other.id);
    const c = await createConversation(sql, owner, ws, { campaignId: mine.id });
    const provider = ai((r) =>
      lastIsTool(r)
        ? { text: 'I can only work on this campaign here.' }
        : {
            toolCalls: [
              call('get_campaign', { campaignId: other.id }),
              call('update_campaign', { campaignId: other.id, instructions: 'x' }),
              call('start_application', { opportunityId: otherOpp }),
              call('create_campaign', { name: 'Nope', targetRole: 'x' }), // not offered here
            ],
          },
    );
    await turn(owner, provider, c.id, 'Do things to the other campaign');
    const results = toolResults(provider.requests.at(-1)!);
    expect(results.map((r) => r.error)).toEqual([
      'outside_context',
      'outside_context',
      'outside_context',
      'unknown_tool',
    ]);
    const [count] = await sql<{ n: number }[]>`
      select count(*)::int as n from public.agent_actions where conversation_id = ${c.id}`;
    expect(count?.n).toBe(0);
    // The database enforces the same boundary even if the code were bypassed.
    await expect(
      withUserContext(
        sql,
        owner,
        (tx) => tx`select private.propose_agent_action(${c.id}, 'update_campaign', '{}'::jsonb,
          'x', ${other.id}, null)`,
      ),
    ).rejects.toMatchObject({ message: 'invalid_action' });
  });

  it('grounding: claims about the member that no record supports are removed from the reply', async () => {
    const c = await createConversation(sql, owner, ws, {});
    const provider = ai((r) =>
      lastIsTool(r)
        ? {
            text: [
              'Your profile is a good start.',
              'You built the merchant dashboard at Paystack in React. You led the payments team at Google for 17 years.',
              'Want me to suggest roles?',
            ].join('\n'),
          }
        : { toolCalls: [call('get_profile', {})] },
    );
    const events: AssistantEvent[] = [];
    await turn(owner, provider, c.id, 'Summarise my background', { events });
    const done = events.find((e) => e.type === 'done') as Extract<AssistantEvent, { type: 'done' }>;
    expect(done.content).toContain('Paystack');
    expect(done.content).not.toContain('Google');
    expect(done.removedClaims).toMatchObject([
      {
        text: expect.stringContaining('Google'),
        unsupported: expect.arrayContaining(['17', 'Google']),
      },
    ]);
    const detail = await getConversationDetail(sql, owner, ws, c.id);
    expect(detail.messages.at(-1)!.content).toBe(done.content);
    expect(detail.messages.at(-1)!.payload.removedClaims).toHaveLength(1);
  });

  it('drafts and follow-ups: grounded drafts on confirm; follow-ups are scheduled (M10) to a destination the member typed, and can be cancelled', async () => {
    const campaign = await newCampaign(owner);
    const opp = await insertOpportunity(campaign.id);
    const c = await createConversation(sql, owner, ws, { campaignId: campaign.id });
    // Start the application (ask first campaign → confirm).
    const starting = ai((r) =>
      lastIsTool(r)
        ? { text: 'Confirm to start.' }
        : { toolCalls: [call('start_application', { opportunityId: opp })] },
    );
    const ev1: AssistantEvent[] = [];
    await turn(owner, starting, c.id, 'Start the Acme one', { events: ev1 });
    const startId = (ev1.find((e) => e.type === 'action') as { action: { id: string } }).action.id;
    await confirmAction({ sql, actor: owner, ai: starting }, ws, startId);
    const app = (await listApplications(sql, owner, ws, { campaignId: campaign.id }))[0]!;

    // Cover letter draft on confirm, grounded by M9.
    const drafting = ai((r) =>
      lastIsTool(r)
        ? { text: 'Confirm and I’ll write it.' }
        : { toolCalls: [call('draft_document', { applicationId: app.id, kind: 'cover_letter' })] },
    );
    const ev2: AssistantEvent[] = [];
    await turn(owner, drafting, c.id, 'Write my cover letter', { events: ev2 });
    const draftId = (ev2.find((e) => e.type === 'action') as { action: { id: string } }).action.id;
    const drafted = await confirmAction({ sql, actor: owner, ai: drafting }, ws, draftId);
    expect(drafted.status).toBe('succeeded');
    const [doc] = await sql<{ kind: string; grounding_status: string }[]>`
      select kind, grounding_status from public.application_documents where application_id = ${app.id}`;
    expect(doc).toMatchObject({ kind: 'cover_letter', grounding_status: 'grounded' });

    // A follow-up (M10 follow-ups: scheduled, backed by a send_followup approval): a guessed
    // address is refused…
    const guessing = ai((r) =>
      lastIsTool(r)
        ? { text: 'What address should I send it to?' }
        : {
            toolCalls: [
              call('propose_follow_up', { applicationId: app.id, destination: 'hr@acme.com' }),
            ],
          },
    );
    await turn(owner, guessing, c.id, 'Follow up with Acme please');
    expect(toolResults(guessing.requests.at(-1)!)[0]).toMatchObject({
      error: 'destination_not_from_user',
    });
    // (fresh per-minute rate-limit window: this test takes more turns than a minute allows)
    await sql`update public.ai_usage_events set created_at = now() - interval '2 days'`;
    // …request_send_approval does not take follow-ups (they are scheduled instead)…
    const viaApproval = ai((r) =>
      lastIsTool(r)
        ? { text: 'I will schedule it instead.' }
        : {
            toolCalls: [
              call('request_send_approval', {
                applicationId: app.id,
                actionType: 'send_followup',
                destination: 'talent@acme.com',
              }),
            ],
          },
    );
    await turn(owner, viaApproval, c.id, 'Ask approval to follow up with talent@acme.com');
    expect(toolResults(viaApproval.requests.at(-1)!)[0]).toMatchObject({
      error: 'use_propose_follow_up',
    });
    // …the member's own address is accepted, and confirming writes the message and schedules
    // an M10 follow-up waiting for approval.
    const when = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000).toISOString();
    const following = ai((r) =>
      lastIsTool(r)
        ? { text: 'Confirm and I’ll prepare it.' }
        : {
            toolCalls: [
              call('propose_follow_up', {
                applicationId: app.id,
                destination: 'talent@acme.com',
                scheduledFor: when,
              }),
            ],
          },
    );
    const ev3: AssistantEvent[] = [];
    await turn(owner, following, c.id, 'Send it to talent@acme.com in 3 days', { events: ev3 });
    const followId = (ev3.find((e) => e.type === 'action') as { action: { id: string } }).action.id;
    const followed = await confirmAction({ sql, actor: owner, ai: following }, ws, followId);
    expect(followed, JSON.stringify(followed)).toMatchObject({ status: 'succeeded' });
    expect(followed.outcome).toContain('Nothing is sent');
    const approvals = await listApprovals(sql, owner, ws, { filter: 'pending' });
    expect(approvals.find((p) => p.applicationId === app.id)).toMatchObject({
      actionType: 'send_followup',
      destination: 'talent@acme.com',
      status: 'pending',
      executionStatus: 'not_started',
    });
    const [scheduled] = await sql<{ id: string; recipient: string; scheduled_for: Date }[]>`
      select id, recipient, scheduled_for from public.follow_ups where application_id = ${app.id}`;
    expect(scheduled).toMatchObject({ recipient: 'talent@acme.com' });
    expect(scheduled!.scheduled_for.toISOString()).toBe(when);

    // Cancelling it is an action too (always asks), through M10's cancelFollowUp.
    const cancelling = ai((r) =>
      lastIsTool(r)
        ? { text: 'Confirm to cancel it.' }
        : {
            toolCalls: [
              call('cancel_follow_up', { applicationId: app.id, followUpId: scheduled!.id }),
            ],
          },
    );
    const ev4: AssistantEvent[] = [];
    await turn(owner, cancelling, c.id, 'Cancel that follow-up', { events: ev4 });
    const cancelAction = (ev4.find((e) => e.type === 'action') as { action: ActionView }).action;
    expect(cancelAction.status).toBe('proposed');
    const cancelled = await confirmAction(
      { sql, actor: owner, ai: cancelling },
      ws,
      cancelAction.id,
    );
    expect(cancelled, JSON.stringify(cancelled)).toMatchObject({ status: 'succeeded' });
    const [after] = await sql<{ cancelled_at: Date | null }[]>`
      select cancelled_at from public.follow_ups where id = ${scheduled!.id}`;
    expect(after!.cancelled_at).not.toBeNull();
  });

  it('streaming: events arrive in order; without streaming the provider falls back to one delta', async () => {
    const c = await createConversation(sql, owner, ws, {});
    const provider = ai(
      (r) =>
        lastIsTool(r)
          ? { text: 'You have no applications yet. Want me to find openings?' }
          : { toolCalls: [call('list_applications', {})], text: 'Let me check. ' },
      { chunkSize: 5 },
    );
    const events: AssistantEvent[] = [];
    await turn(owner, provider, c.id, 'How are my applications going?', { events });
    const types = events.map((e) => e.type);
    expect(types[0]).toBe('start');
    expect(types.at(-1)).toBe('done');
    expect(types).toContain('tool');
    expect(types.filter((t) => t === 'delta').length).toBeGreaterThan(5);
    expect(types.indexOf('tool')).toBeLessThan(types.lastIndexOf('delta'));
    const text = events
      .filter((e): e is Extract<AssistantEvent, { type: 'delta' }> => e.type === 'delta')
      .map((e) => e.text)
      .join('');
    const done = events.at(-1) as Extract<AssistantEvent, { type: 'done' }>;
    expect(text.trim()).toBe(done.content);
    expect(provider.streamed).toBe(2);

    const plain = ai(() => ({ text: 'Plain answer.' }), { streaming: false });
    const ev: AssistantEvent[] = [];
    await turn(owner, plain, c.id, 'Hi', { events: ev });
    expect(ev.filter((e) => e.type === 'delta').map((e) => (e as { text: string }).text)).toEqual([
      'Plain answer.',
    ]);
    expect(plain.streamed).toBe(0);
  });

  it('cancel: Stop aborts the AI call on the server, keeps the partial reply, and frees the conversation', async () => {
    const c = await createConversation(sql, owner, ws, {});
    const registry = new TurnRegistry();
    const provider = ai(() => ({ hang: true, text: 'Here is the start of my answer' }), {
      chunkSize: 10,
    });
    const events: AssistantEvent[] = [];
    const running = turn(owner, provider, c.id, 'Tell me everything', { events, registry });
    for (let i = 0; i < 50 && !events.some((e) => e.type === 'delta'); i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(registry.isRunning(c.id)).toBe(true);
    expect(registry.cancel(c.id, member.userId)).toBe(false); // only the member who started it
    expect(registry.cancel(c.id, owner.userId)).toBe(true);
    const result = await running;
    expect(result.outcome.status).toBe('cancelled');
    expect(registry.isRunning(c.id)).toBe(false);
    const detail = await getConversationDetail(sql, owner, ws, c.id);
    expect(detail.messages.at(-1)).toMatchObject({
      kind: 'reply',
      content: 'Here is the start of my answer',
      payload: { stopped: true },
    });
    const [usage] = await sql<{ status: string; failure_reason: string }[]>`
      select status, failure_reason from public.ai_usage_events
      where conversation_id = ${c.id} order by created_at desc limit 1`;
    expect(usage).toMatchObject({ status: 'failed', failure_reason: 'cancelled' });

    // The conversation is free again straight away (not "still answering").
    const next = await turn(
      owner,
      ai(() => ({ text: 'Back.' })),
      c.id,
      'Hello again',
      { registry },
    );
    expect(next.outcome.status).toBe('replied');

    // An aborted request signal (closed stream) cancels too; nothing written → a notice.
    const abort = new AbortController();
    abort.abort();
    const closed = await turn(
      owner,
      ai(() => ({ text: 'unused' })),
      c.id,
      'Bye',
      {
        signal: abort.signal,
        registry,
      },
    );
    expect(closed.outcome.status).toBe('cancelled');
    expect((await getConversationDetail(sql, owner, ws, c.id)).messages.at(-1)).toMatchObject({
      kind: 'notice',
      payload: { stopped: true },
    });
  });

  it('rate limits: chat turns, proposed actions per hour, and actions per turn are capped', async () => {
    const memories = await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        addMemory(sql, owner, ws, { kind: 'fact', body: `Bulk note ${i}` } as never),
      ),
    );
    const c = await createConversation(sql, owner, ws, {});
    // Per turn: at most 4 calls a round and 3 actions a turn.
    const provider = ai((r) =>
      lastIsTool(r)
        ? { text: 'Proposed a few.' }
        : {
            toolCalls: memories.map((m) => call('forget_memory', { memoryId: m.id })),
          },
    );
    await turn(owner, provider, c.id, 'Forget five notes');
    const results = toolResults(provider.requests.at(-1)!);
    expect(results).toHaveLength(ASSISTANT_LIMITS.maxCallsPerRound);
    expect(results.map((r) => r.status ?? r.error)).toEqual([
      'awaiting_confirmation',
      'awaiting_confirmation',
      'awaiting_confirmation',
      'too_many_actions',
    ]);
    await clearMemories(sql, owner, ws);

    // Per member per hour (database): the 21st proposal is refused with 429.
    await sql`update public.agent_actions set created_at = now() - interval '2 days'`;
    const c2 = await createConversation(sql, owner, ws, {});
    const propose = () =>
      withUserContext(
        sql,
        owner,
        (tx) => tx`select private.propose_agent_action(${c2.id}, 'forget_memory', '{}'::jsonb,
          'Forget a note', null, null)`,
      );
    for (let i = 0; i < 10; i++) await propose();
    // 10 open proposals per conversation…
    await expect(propose()).rejects.toMatchObject({ message: 'limit_reached' });
    await sql`update public.agent_actions set status = 'cancelled', decided_at = now()
              where conversation_id = ${c2.id}`;
    for (let i = 0; i < 10; i++) await propose();
    await sql`update public.agent_actions set status = 'cancelled', decided_at = now()
              where conversation_id = ${c2.id}`;
    // …and 20 an hour per member.
    await expect(propose()).rejects.toMatchObject({
      message: 'action_rate_limited',
      code: 'ZA429',
    });

    // Chat turns keep M6's limit (6 a minute).
    await sql`update public.ai_usage_events set created_at = now() - interval '2 days'`;
    const quick = ai(() => ({ text: 'ok' }));
    for (let i = 0; i < 6; i++) await turn(owner, quick, c.id, `ping ${i}`);
    await expect(turn(owner, quick, c.id, 'one more')).rejects.toMatchObject({ httpStatus: 429 });
  });

  it('long threads: older messages are summarised once, stored, and used as context', async () => {
    const c = await createConversation(sql, owner, ws, {});
    await withUserContext(sql, owner, async (tx) => {
      for (let i = 0; i < 30; i++) {
        await appendMessage(tx, c.id, {
          role: i % 2 === 0 ? 'user' : 'assistant',
          kind: i % 2 === 0 ? 'text' : 'notice',
          generatedBy: i % 2 === 0 ? 'user' : 'system',
          content: `Message number ${i}`,
        });
      }
    });
    const provider = ai((r) =>
      r.messages[0]!.content.startsWith('Summarise')
        ? { text: 'The member discussed thirty numbered messages.' }
        : { text: 'Continuing.' },
    );
    await turn(owner, provider, c.id, 'Where were we?');
    // The summary is written after the reply (never on the way to the first word).
    let conv: { summary: string | null; summary_through_seq: string | null } | undefined;
    for (let i = 0; i < 100; i++) {
      [conv] = await sql<{ summary: string | null; summary_through_seq: string | null }[]>`
        select summary, summary_through_seq from public.agent_conversations where id = ${c.id}`;
      if (conv?.summary) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(conv!.summary).toBe('The member discussed thirty numbered messages.');
    const first = provider.requests.find((r) => !r.messages[0]!.content.startsWith('Summarise'))!;
    expect(first.messages.map((m) => m.content).join('\n')).toContain('Message number 29');
    // Next turn: the stored summary is used and no new summary is needed yet.
    const again = ai(() => ({ text: 'Yes.' }));
    await turn(owner, again, c.id, 'Ok');
    expect(again.requests.some((r) => r.messages[0]!.content.startsWith('Summarise'))).toBe(false);
    const prompt = again.requests[0]!.messages.map((m) => m.content).join('\n');
    expect(prompt).toContain('EARLIER IN THIS CONVERSATION');
    expect(prompt).toContain('Message number 29');
    expect(prompt).not.toContain('Message number 3\n');
  });

  it('briefing: pending approvals, follow-ups due, drafts, campaigns, next steps', async () => {
    const campaign = await newCampaign(owner, { name: 'Briefing campaign' });
    const opp1 = await insertOpportunity(campaign.id);
    const opp2 = await insertOpportunity(campaign.id);
    await sql`update public.opportunities set title = 'Platform Engineer' where id = ${opp2}`;
    const mk = (opportunityId: string) =>
      withUserContext(
        sql,
        owner,
        async (tx) =>
          (
            await tx<
              { id: string }[]
            >`select private.create_application(${opportunityId}, null) as id`
          )[0]!.id,
      );
    const applied = await mk(opp1);
    await mk(opp2);
    await sql`update public.applications set stage = 'applied', applied_at = now() - interval '9 days',
              applied_via = 'manual' where id = ${applied}`;
    const b = await buildBriefing(sql, owner, ws, campaign.id);
    expect(b.scope).toEqual({ type: 'campaign', campaignId: campaign.id });
    expect(b.followUps).toMatchObject([{ id: applied, days: 9 }]);
    expect(b.draftsToFinish.map((d) => d.title)).toEqual(['Platform Engineer']);
    expect(b.campaigns).toMatchObject([{ name: 'Briefing campaign', autopilot: false }]);
    expect(b.nextSteps.map((s) => s.label)).toEqual(
      expect.arrayContaining([expect.stringContaining('Follow up on Frontend Engineer')]),
    );
    // Outsiders get nothing.
    await expect(buildBriefing(sql, outsider, ws, null)).rejects.toMatchObject({ httpStatus: 404 });
    expect((await buildBriefing(sql, outsider, otherWs, null)).campaigns).toEqual([]);
  });
});
