/**
 * M6 database integration tests against a real Postgres (TEST_DATABASE_URL, a
 * THROWAWAY server; each run creates and drops its own database). The AI provider is a
 * TEST-ONLY scripted stand-in: no live model is called. Covers grants and RLS,
 * conversation privacy, the "not configured" path, AI turns with tool calls and
 * structured output, grounding of suggestions, saving answers at the correct scope
 * (never across scopes), rate limiting, failure handling and archived campaigns.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AiProviderError } from '@zuilt/ai';
import { TestOnlyScriptedAiProvider, type ScriptedReply } from '@zuilt/ai/testing';
import {
  confirmCampaignContext,
  createCampaign,
  createCampaignInput,
  getCampaignContext,
  setCampaignStatus,
} from '@zuilt/campaigns';
import { withUserContext, type Sql } from '@zuilt/db';
import { createTestDatabase, insertAuthUser, type TestDatabase } from '@zuilt/db/testing';
import {
  completeCvUpload,
  getProfile,
  reviewFact,
  startCvUpload,
  UnconfiguredPortfolioAdapter,
  type IdentityDeps,
} from '@zuilt/identity';
import {
  buildTestPdf,
  TestOnlyMemoryStorage,
  TestOnlyStubAiProvider,
} from '@zuilt/identity/testing';
import { acceptInvitation, createInvitation, createWorkspace } from '@zuilt/workspaces';
import type { GenerateRequest } from '@zuilt/ai';
import { sendAgentMessage, type AgentDeps } from './engine';
import {
  answerClarification,
  assessConversation,
  createConversation,
  deleteConversation,
  dismissClarification,
  getConversationDetail,
  listAgentExecutions,
  listConversations,
  renameConversation,
} from './service';

const baseUrl = process.env.TEST_DATABASE_URL;
type Actor = { userId: string; email: string };

const turn = (over: Record<string, unknown> = {}) => ({
  reply: 'Noted.',
  objective: 'Set up the campaign',
  intent: 'provide_information',
  missingInformation: [],
  clarificationQuestions: [],
  proposedContext: [],
  references: [],
  ...over,
});

describe.skipIf(!baseUrl)('central agent (TEST_DATABASE_URL)', () => {
  let db: TestDatabase;
  let sql: Sql;
  let owner: Actor;
  let member: Actor;
  let outsider: Actor;
  let ws: string;
  let other: string;
  let storage: TestOnlyMemoryStorage;
  let seq = 0;

  const actor = (u: { id: string; email: string }): Actor => ({ userId: u.id, email: u.email });
  const idDeps = (a: Actor): IdentityDeps => ({
    sql,
    actor: a,
    storage,
    ai: new TestOnlyStubAiProvider(() => ({})),
    portfolio: { adapter: new UnconfiguredPortfolioAdapter() },
  });
  const deps = (a: Actor, ai: AgentDeps['ai'], extra: Partial<AgentDeps> = {}): AgentDeps => ({
    sql,
    actor: a,
    ai,
    ...extra,
  });
  const scripted = (fn: (r: GenerateRequest, i: number) => ScriptedReply) =>
    new TestOnlyScriptedAiProvider(fn);
  const unconfigured = new TestOnlyScriptedAiProvider(() => {
    throw new Error('must not be called');
  }, false);

  async function uploadCv(a: Actor, title: string) {
    const bytes = buildTestPdf(['Ada Lovelace']);
    const started = await startCvUpload(idDeps(a), ws, {
      fileName: 'cv.pdf',
      mimeType: 'application/pdf',
      sizeBytes: bytes.length,
      title,
    });
    storage.put(started.upload.path, bytes);
    await completeCvUpload(idDeps(a), ws, started.cvId, started.versionId);
    return started.cvId;
  }

  const newCampaign = (a: Actor, over: Record<string, unknown> = {}) =>
    createCampaign(
      sql,
      a,
      ws,
      createCampaignInput.parse({
        name: `Campaign ${++seq}`,
        targetRole: 'Frontend Developer',
        ...over,
      }),
    );

  beforeAll(async () => {
    db = await createTestDatabase(baseUrl!, 'agent');
    sql = db.sql;
    storage = new TestOnlyMemoryStorage();
    owner = actor(await insertAuthUser(sql, { email: 'owner@a6.test' }));
    member = actor(await insertAuthUser(sql, { email: 'member@a6.test' }));
    outsider = actor(await insertAuthUser(sql, { email: 'outsider@a6.test' }));
    ws = (await createWorkspace(sql, owner, { name: 'Ada' })).workspaceId;
    other = (await createWorkspace(sql, outsider, { name: 'Other' })).workspaceId;
    const inv = await createInvitation(sql, owner, ws, { email: member.email, role: 'member' });
    await acceptInvitation(sql, member, { token: inv.token });
  }, 60_000);

  afterAll(async () => {
    await db?.drop();
  });

  it('grants: no direct writes, operations for authenticated only, internals for nobody, RLS on', async () => {
    for (const table of [
      'agent_conversations',
      'agent_messages',
      'agent_clarifications',
      'ai_usage_events',
      'agent_executions',
      'agent_execution_steps',
    ]) {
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
        (tx) =>
          tx`insert into public.agent_conversations (workspace_id, owner_id) values (${ws}, ${owner.userId})`,
      ),
    ).rejects.toMatchObject({ code: '42501' });
    const rows = await sql<{ fn: string; anon: boolean; authenticated: boolean }[]>`
      select p.oid::regprocedure::text as fn,
             has_function_privilege('anon', p.oid, 'execute') as anon,
             has_function_privilege('authenticated', p.oid, 'execute') as authenticated
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'private'`;
    const byName = new Map(rows.map((r) => [r.fn.split('(')[0], r]));
    for (const op of [
      'create_agent_conversation',
      'rename_agent_conversation',
      'delete_agent_conversation',
      'append_agent_message',
      'begin_ai_call',
      'finish_ai_call',
      'add_agent_clarifications',
      'answer_agent_clarification',
      'dismiss_agent_clarification',
      'add_agent_proposals',
      'confirm_campaign_context',
    ]) {
      expect(byName.get(`private.${op}`), op).toMatchObject({ anon: false, authenticated: true });
    }
    expect(byName.get('private.lock_agent_conversation')).toMatchObject({
      anon: false,
      authenticated: false,
    });
    expect(rows.filter((r) => r.anon).map((r) => r.fn)).toEqual([
      'private.get_invitation_preview(bytea)',
    ]);
    const noRls = await sql`
      select relname from pg_class
      where relnamespace = 'public'::regnamespace and relkind = 'r' and not relrowsecurity`;
    expect(noRls).toEqual([]);
  });

  it('conversations are private to their owner and scoped to one workspace/campaign', async () => {
    const campaign = await newCampaign(owner);
    const mine = await createConversation(sql, owner, ws, { campaignId: campaign.id });
    expect(mine).toMatchObject({
      campaign: { id: campaign.id, name: campaign.name },
      title: null,
      messageCount: 0,
    });
    const wsChat = await createConversation(sql, owner, ws, { title: 'Profile chat' });
    expect(wsChat.campaign).toBeNull();

    // Another member of the same workspace cannot see, read, post to or delete it.
    expect(await listConversations(sql, member, ws)).toEqual([]);
    await expect(getConversationDetail(sql, member, ws, mine.id)).rejects.toMatchObject({
      httpStatus: 404,
    });
    await expect(
      sendAgentMessage(deps(member, unconfigured), ws, mine.id, 'hi'),
    ).rejects.toMatchObject({
      httpStatus: 404,
    });
    await expect(
      withUserContext(
        sql,
        member,
        (tx) => tx`select private.delete_agent_conversation(${mine.id})`,
      ),
    ).rejects.toMatchObject({ code: 'ZA404' });
    // Non-members: 404 everywhere; a campaign from another workspace is refused.
    await expect(listConversations(sql, outsider, ws)).rejects.toMatchObject({ httpStatus: 404 });
    await expect(
      createConversation(sql, outsider, other, { campaignId: campaign.id }),
    ).rejects.toMatchObject({
      httpStatus: 404,
    });
    // RLS: direct reads return nothing for others.
    const seen = await withUserContext(
      sql,
      member,
      (tx) => tx`select id from public.agent_conversations`,
    );
    expect(seen).toEqual([]);

    const filtered = await listConversations(sql, owner, ws, { campaignId: campaign.id });
    expect(filtered.map((c) => c.id)).toEqual([mine.id]);
    expect((await renameConversation(sql, owner, ws, mine.id, 'Renamed')).title).toBe('Renamed');
    await expect(renameConversation(sql, owner, ws, mine.id, ' ')).rejects.toMatchObject({
      httpStatus: 400,
    });
  });

  it('without an AI key: stores the message, says so honestly, and asks rule-based questions', async () => {
    const campaign = await newCampaign(owner);
    const conv = await createConversation(sql, owner, ws, { campaignId: campaign.id });
    const { outcome } = await sendAgentMessage(
      deps(owner, unconfigured),
      ws,
      conv.id,
      'Help me apply for frontend jobs',
    );
    expect(outcome.status).toBe('not_configured');
    const detail = await getConversationDetail(sql, owner, ws, conv.id);
    expect(detail.conversation.title).toBe('Help me apply for frontend jobs');
    expect(detail.messages.map((m) => [m.role, m.kind, m.generatedBy])).toEqual([
      ['user', 'text', 'user'],
      ['assistant', 'notice', 'rules'],
    ]);
    expect(detail.messages[1]!.content).toContain('not configured');
    expect(detail.messages.some((m) => m.generatedBy === 'ai')).toBe(false);
    expect(detail.clarifications.map((q) => q.key)).toEqual([
      'salary_expectation',
      'target_location',
      'work_arrangement',
    ]);
    expect(
      detail.clarifications.every((q) => q.generatedBy === 'rules' && q.status === 'open'),
    ).toBe(true);
    // No AI usage is recorded when nothing was called.
    const [usage] = await sql<
      { n: number }[]
    >`select count(*)::int as n from public.ai_usage_events where conversation_id = ${conv.id}`;
    expect(usage!.n).toBe(0);
    // Asking again does not duplicate open questions.
    await sendAgentMessage(deps(owner, unconfigured), ws, conv.id, 'and?');
    expect((await getConversationDetail(sql, owner, ws, conv.id)).clarifications).toHaveLength(3);
  });

  it('answers are saved at the correct scope and are never promoted across scopes', async () => {
    const cvId = await uploadCv(owner, 'Frontend CV');
    const campaign = await newCampaign(owner);
    const conv = await createConversation(sql, owner, ws, { campaignId: campaign.id });
    await sendAgentMessage(deps(owner, unconfigured), ws, conv.id, 'Start');
    let detail = await getConversationDetail(sql, owner, ws, conv.id);
    const cvQ = detail.clarifications.find((q) => q.key === 'campaign_cv')!;
    expect(cvQ).toMatchObject({
      answerType: 'choice',
      blocking: true,
      savesTo: 'the campaign’s CV selection',
    });
    expect(cvQ.options.map((o) => o.value)).toContain(cvId);
    const salaryQ = detail.clarifications.find((q) => q.key === 'salary_expectation')!;

    // Choice answers must be one of the options.
    await expect(
      answerClarification(sql, owner, ws, conv.id, cvQ.id, crypto.randomUUID()),
    ).rejects.toMatchObject({ httpStatus: 400 });
    expect(await answerClarification(sql, owner, ws, conv.id, cvQ.id, cvId)).toEqual({
      target: 'campaign_cv',
      recordId: cvId,
    });
    await answerClarification(sql, owner, ws, conv.id, salaryQ.id, '70,000 GBP a year');
    await expect(
      answerClarification(sql, owner, ws, conv.id, salaryQ.id, 'again'),
    ).rejects.toMatchObject({
      httpStatus: 409,
    });

    const bundle = await getCampaignContext(sql, owner, ws, campaign.id);
    expect(bundle.campaign.primaryCv?.cvId).toBe(cvId);
    expect(bundle.context).toEqual([
      expect.objectContaining({
        kind: 'preference',
        body: 'Salary expectation: 70,000 GBP a year',
        source: 'user',
        verificationStatus: 'user_provided',
      }),
    ]);
    // Nothing reached the professional profile or another campaign.
    const profile = await getProfile(sql, owner, ws);
    expect(
      [...profile.facts, ...profile.pending].some((f) =>
        JSON.stringify(f.value).includes('70,000'),
      ),
    ).toBe(false);
    const sibling = await newCampaign(owner);
    expect((await getCampaignContext(sql, owner, ws, sibling.id)).context).toEqual([]);

    detail = await getConversationDetail(sql, owner, ws, conv.id);
    expect(detail.messages.at(-1)).toMatchObject({ kind: 'notice', generatedBy: 'system' });
    expect(detail.messages.at(-1)!.content).toContain(
      'Saved to campaign context — Salary expectation: 70,000 GBP a year',
    );

    // The answered requirement is now satisfied; a new conversation on the same
    // campaign does not ask again; the sibling campaign still asks (no leakage).
    const { assessment } = await assessConversation(sql, owner, detail.conversation);
    expect(assessment.requirements.find((r) => r.key === 'salary_expectation')?.status).toBe(
      'satisfied',
    );
    expect(assessment.requirements.find((r) => r.key === 'campaign_cv')?.status).toBe('satisfied');
    const again = await createConversation(sql, owner, ws, { campaignId: campaign.id });
    await sendAgentMessage(deps(owner, unconfigured), ws, again.id, 'Hi');
    const keys = (await getConversationDetail(sql, owner, ws, again.id)).clarifications.map(
      (q) => q.key,
    );
    expect(keys).not.toContain('salary_expectation');
    expect(keys).not.toContain('campaign_cv');
    const sib = await createConversation(sql, owner, ws, { campaignId: sibling.id });
    await sendAgentMessage(deps(owner, unconfigured), ws, sib.id, 'Hi');
    expect(
      (await getConversationDetail(sql, owner, ws, sib.id)).clarifications.map((q) => q.key),
    ).toContain('salary_expectation');

    // Deleting a conversation keeps the answered question, so the scope remembers it.
    await deleteConversation(sql, owner, ws, conv.id);
    const [kept] = await sql<{ n: number }[]>`
      select count(*)::int as n from public.agent_clarifications
      where key = 'salary_expectation' and campaign_id = ${campaign.id} and status = 'answered'`;
    expect(kept!.n).toBe(1);
    const audit = await sql<{ action: string }[]>`
      select action from public.audit_logs where workspace_id = ${ws} and action like 'agent.%'`;
    expect(audit.map((a) => a.action)).toEqual(
      expect.arrayContaining([
        'agent.conversation_created',
        'agent.clarification_answered',
        'agent.conversation_deleted',
      ]),
    );
  });

  it('workspace answers become user-provided profile facts; dismissing stops the question here', async () => {
    const conv = await createConversation(sql, member, ws, {});
    await sendAgentMessage(deps(member, unconfigured), ws, conv.id, 'Hello');
    const detail = await getConversationDetail(sql, member, ws, conv.id);
    const nameQ = detail.clarifications.find((q) => q.key === 'profile_name')!;
    const goalQ = detail.clarifications.find((q) => q.key === 'career_goal')!;
    expect(nameQ.savesTo).toBe('your professional profile');
    const saved = await answerClarification(sql, member, ws, conv.id, nameQ.id, 'Ada Lovelace');
    expect(saved.target).toBe('profile_fact');
    const profile = await getProfile(sql, member, ws);
    expect(profile.facts.find((f) => f.id === saved.recordId)).toMatchObject({
      category: 'name',
      value: { fullName: 'Ada Lovelace' },
      source: 'user',
      verificationStatus: 'user_provided',
      scope: 'professional_identity',
    });
    await dismissClarification(sql, member, ws, conv.id, goalQ.id);
    await sendAgentMessage(deps(member, unconfigured), ws, conv.id, 'Hello again');
    const after = await getConversationDetail(sql, member, ws, conv.id);
    expect(
      after.clarifications.filter((q) => q.key === 'career_goal').map((q) => q.status),
    ).toEqual(['dismissed']);
    expect(after.clarifications.filter((q) => q.key === 'profile_name')).toHaveLength(1);
    // Another member cannot answer someone else's question.
    await expect(
      withUserContext(
        sql,
        owner,
        (tx) => tx`select private.answer_agent_clarification(${goalQ.id}, 'x')`,
      ),
    ).rejects.toMatchObject({ code: 'ZA404' });
  });

  it('AI turn (campaign): structured reply, grounded suggestions stay unverified, AI questions save to the campaign', async () => {
    const campaign = await newCampaign(owner, {
      workArrangements: ['remote'],
      salary: { min: 1, currency: 'GBP', period: 'year' },
    });
    const conv = await createConversation(sql, owner, ws, { campaignId: campaign.id });
    const ai = scripted((req) => {
      expect(req.tools).toBeUndefined(); // no tools are offered in campaign chats
      return {
        data: turn({
          reply: 'I will keep fintech companies in mind. What notice period do you have?',
          references: [
            { type: 'campaign', id: campaign.id },
            { type: 'campaign', id: crypto.randomUUID() },
          ],
          clarificationQuestions: [
            {
              key: 'notice_period',
              label: 'Notice period',
              question: 'What notice period do you have?',
              reason: 'Employers ask',
              kind: 'constraint',
            },
          ],
          proposedContext: [
            {
              statement: 'Prefers fintech companies',
              kind: 'preference',
              evidence: 'I would love to work in fintech',
              confidence: 0.85,
            },
            {
              statement: 'Has 10 years of Rust',
              kind: 'note',
              evidence: '10 years of Rust',
              confidence: 0.99,
            },
          ],
        }),
      };
    });
    const { outcome } = await sendAgentMessage(
      deps(owner, ai),
      ws,
      conv.id,
      'I would love to work in fintech.',
    );
    expect(outcome.status).toBe('replied');
    expect(ai.requests).toHaveLength(1);
    const req = ai.requests[0]!;
    expect(req.responseSchema).toBeDefined();
    expect(req.messages[1]!.content).toContain(`[campaign ${campaign.id}]`);
    expect(req.messages.at(-1)).toEqual({
      role: 'user',
      content: 'I would love to work in fintech.',
    });

    const detail = await getConversationDetail(sql, owner, ws, conv.id);
    const reply = detail.messages.at(-1)!;
    expect(reply).toMatchObject({ role: 'assistant', kind: 'reply', generatedBy: 'ai' });
    expect(reply.payload.references).toEqual([{ type: 'campaign', id: campaign.id }]);
    expect(reply.payload.droppedSuggestions).toBe(1);
    expect(detail.suggestions).toEqual([
      expect.objectContaining({
        target: 'campaign_context',
        text: 'Prefers fintech companies',
        status: 'unverified',
        confidence: 0.85,
      }),
    ]);
    const [msgRow] = await sql<{ provider: string; model: string; usage_id: string }[]>`
      select provider, model, usage_id from public.agent_messages where id = ${reply.id}`;
    expect(msgRow).toMatchObject({ provider: 'gemini', model: 'test-only-scripted' });
    const [usage] =
      await sql`select status, ai_calls, input_tokens, output_tokens from public.ai_usage_events where id = ${msgRow!.usage_id}`;
    expect(usage).toMatchObject({
      status: 'succeeded',
      ai_calls: 1,
      input_tokens: 100,
      output_tokens: 20,
    });

    const bundle = await getCampaignContext(sql, owner, ws, campaign.id);
    const suggestion = bundle.context.find((c) => c.body === 'Prefers fintech companies')!;
    expect(suggestion).toMatchObject({
      source: 'agent',
      verificationStatus: 'ai_inferred_unverified',
      evidence: 'I would love to work in fintech',
    });
    expect(bundle.context.some((c) => c.body.includes('Rust'))).toBe(false);
    // Unverified suggestions never reach the profile.
    const profile = await getProfile(sql, owner, ws);
    expect([...profile.facts, ...profile.pending].some((f) => f.label.includes('fintech'))).toBe(
      false,
    );

    const q = detail.clarifications.find((x) => x.key === 'notice_period')!;
    expect(q).toMatchObject({ generatedBy: 'ai', saveTarget: 'campaign_context', blocking: false });
    await answerClarification(sql, owner, ws, conv.id, q.id, 'One month');
    expect(
      (await getCampaignContext(sql, owner, ws, campaign.id)).context.map((c) => c.body),
    ).toContain('Notice period: One month');

    // A person confirms the suggestion; confirming twice is refused.
    expect(
      (await confirmCampaignContext(sql, member, ws, campaign.id, suggestion.id))
        .verificationStatus,
    ).toBe('user_verified');
    await expect(
      confirmCampaignContext(sql, member, ws, campaign.id, suggestion.id),
    ).rejects.toMatchObject({ httpStatus: 409 });
    expect((await getConversationDetail(sql, owner, ws, conv.id)).suggestions[0]!.status).toBe(
      'confirmed',
    );
  });

  it('AI turn (workspace): read-only tool calls, then a reply; suggestions join the profile review queue', async () => {
    const campaign = await newCampaign(owner, { name: 'Data roles', targetRole: 'Data Engineer' });
    const conv = await createConversation(sql, owner, ws, {});
    const ai = scripted((req, i) => {
      if (i === 0) {
        expect(req.tools?.map((t) => t.name)).toEqual(['get_campaign_details']);
        return {
          toolCalls: [
            { name: 'get_campaign_details', args: { campaignId: campaign.id }, signature: 'sig' },
            { name: 'get_campaign_details', args: { campaignId: 'not-a-uuid' } },
            { name: 'send_email', args: {} },
          ],
        };
      }
      if (i === 1) return { text: 'done with tools' };
      return {
        data: turn({
          reply: 'Your Data roles campaign targets Data Engineer.',
          proposedContext: [
            {
              statement: 'Wants to move into data engineering',
              kind: 'preference',
              evidence: 'move into data engineering',
              confidence: 0.8,
            },
          ],
        }),
      };
    });
    const { outcome } = await sendAgentMessage(
      deps(owner, ai),
      ws,
      conv.id,
      'I want to move into data engineering. What does my Data roles campaign target?',
    );
    expect(outcome.status).toBe('replied');
    expect(ai.requests).toHaveLength(3);
    const toolResults = ai.requests[2]!.messages.filter((m) => m.role === 'tool');
    expect(toolResults.map((m) => m.toolName)).toEqual([
      'get_campaign_details',
      'get_campaign_details',
      'send_email',
    ]);
    expect(toolResults[0]!.content).toContain('Data Engineer');
    expect(JSON.parse(toolResults[1]!.content)).toEqual({ error: 'invalid_arguments' });
    expect(JSON.parse(toolResults[2]!.content)).toEqual({ error: 'unknown_tool' });
    expect(ai.requests[2]!.messages.find((m) => m.toolCalls)?.toolCalls?.[0]?.signature).toBe(
      'sig',
    );

    const detail = await getConversationDetail(sql, owner, ws, conv.id);
    expect(detail.messages.at(-1)!.payload.toolsUsed).toEqual([
      'get_campaign_details',
      'send_email',
    ]);
    const s = detail.suggestions[0]!;
    expect(s).toMatchObject({ target: 'profile_fact', status: 'unverified' });
    const profile = await getProfile(sql, owner, ws);
    expect(profile.pending.find((f) => f.id === s.id)).toMatchObject({
      category: 'career_preference',
      source: 'agent',
      verificationStatus: 'ai_extracted_unverified',
      evidence: 'move into data engineering',
    });
    expect(profile.facts.some((f) => f.id === s.id)).toBe(false);
    // Unverified, so a campaign cannot use it yet; after the user accepts it, it can.
    expect(
      (await getCampaignContext(sql, owner, ws, campaign.id)).identityFacts.some(
        (f) => f.id === s.id,
      ),
    ).toBe(false);
    await reviewFact(sql, owner, ws, s.id, 'accept');
    expect(
      (await getCampaignContext(sql, owner, ws, campaign.id)).identityFacts.some(
        (f) => f.id === s.id,
      ),
    ).toBe(true);
    expect((await getConversationDetail(sql, owner, ws, conv.id)).suggestions[0]!.status).toBe(
      'confirmed',
    );
  });

  it('a campaign chat cannot read another campaign through tools (context boundary)', async () => {
    const a = await newCampaign(owner);
    const b = await newCampaign(owner, { instructions: 'SECRET-B' });
    const conv = await createConversation(sql, owner, ws, { campaignId: a.id });
    const ai = scripted(() => ({ data: turn() }));
    const tool = {
      name: 'get_campaign_details',
      description: 'x',
      permission: 'read' as const,
      scopes: ['workspace'] as const,
      input: { safeParse: () => ({ success: true, data: { campaignId: b.id } }) } as never,
      run: async () => ({ leaked: 'SECRET-B' }),
    };
    await sendAgentMessage(deps(owner, ai, { tools: [tool] }), ws, conv.id, 'hi');
    expect(ai.requests).toHaveLength(1);
    expect(JSON.stringify(ai.requests)).not.toContain('SECRET-B');
  });

  it('AI failures leave an honest notice and record a failed usage event; nothing is fabricated', async () => {
    const campaign = await newCampaign(owner);
    const conv = await createConversation(sql, owner, ws, { campaignId: campaign.id });
    const down = scripted(() => ({ error: new AiProviderError('ai_timeout', 'timeout') }));
    const { outcome } = await sendAgentMessage(deps(owner, down), ws, conv.id, 'Hello');
    expect(outcome).toMatchObject({ status: 'failed', reason: 'ai_timeout' });
    const bad = scripted(() => ({ data: { reply: '' } }));
    expect((await sendAgentMessage(deps(owner, bad), ws, conv.id, 'Hello?')).outcome).toMatchObject(
      {
        status: 'failed',
        reason: 'ai_bad_output',
      },
    );
    const detail = await getConversationDetail(sql, owner, ws, conv.id);
    expect(detail.messages.filter((m) => m.generatedBy === 'ai')).toEqual([]);
    expect(detail.messages[1]!.content).toContain('took too long');
    const usage = await sql<{ status: string; failure_reason: string }[]>`
      select status, failure_reason from public.ai_usage_events where conversation_id = ${conv.id} order by created_at`;
    expect(usage).toEqual([
      { status: 'failed', failure_reason: 'ai_timeout' },
      { status: 'failed', failure_reason: 'ai_bad_output' },
    ]);
    expect((await getCampaignContext(sql, owner, ws, campaign.id)).context).toEqual([]);
  });

  it('rate limits AI turns per user and workspace, and one turn at a time per conversation', async () => {
    const limited = actor(await insertAuthUser(sql, { email: 'limited@a6.test' }));
    const lws = (await createWorkspace(sql, limited, { name: 'Limited' })).workspaceId;
    const conv = await createConversation(sql, limited, lws, {});
    const ai = scripted((req) => (req.tools ? { text: 'no tools' } : { data: turn() }));
    for (let i = 0; i < 6; i++) {
      expect(
        (await sendAgentMessage(deps(limited, ai), lws, conv.id, `m${i}`)).outcome.status,
      ).toBe('replied');
    }
    const before = (await getConversationDetail(sql, limited, lws, conv.id)).messages.length;
    await expect(
      sendAgentMessage(deps(limited, ai), lws, conv.id, 'one more'),
    ).rejects.toMatchObject({
      code: 'RATE_LIMITED',
      httpStatus: 429,
    });
    // A refused turn stores nothing.
    expect((await getConversationDetail(sql, limited, lws, conv.id)).messages.length).toBe(before);
    // Without an AI key there is no AI call, so no limit applies.
    expect(
      (await sendAgentMessage(deps(limited, unconfigured), lws, conv.id, 'rules only')).outcome
        .status,
    ).toBe('not_configured');
    // Deleting the conversation does not reset the limit.
    await deleteConversation(sql, limited, lws, conv.id);
    const fresh = await createConversation(sql, limited, lws, {});
    await expect(sendAgentMessage(deps(limited, ai), lws, fresh.id, 'x')).rejects.toMatchObject({
      code: 'RATE_LIMITED',
    });
    // Busy: a started turn blocks a parallel one on the same conversation.
    const busyConv = await createConversation(sql, owner, ws, {});
    await withUserContext(
      sql,
      owner,
      (tx) => tx`select private.begin_ai_call(${busyConv.id}, 'gemini', 'm')`,
    );
    await expect(sendAgentMessage(deps(owner, ai), ws, busyConv.id, 'x')).rejects.toMatchObject({
      httpStatus: 409,
      details: { reason: 'agent_busy' },
    });
    // Usage rows are visible only to their user.
    const seen = await withUserContext(
      sql,
      member,
      (tx) => tx`select id from public.ai_usage_events where user_id <> ${member.userId}`,
    );
    expect(seen).toEqual([]);
  });

  it('archived campaigns are read-only for the agent; deleting a campaign removes its chats', async () => {
    const campaign = await newCampaign(owner);
    const conv = await createConversation(sql, owner, ws, { campaignId: campaign.id });
    await setCampaignStatus(sql, owner, ws, campaign.id, 'archive');
    await expect(
      sendAgentMessage(deps(owner, unconfigured), ws, conv.id, 'hi'),
    ).rejects.toMatchObject({
      httpStatus: 409,
      details: { reason: 'campaign_archived' },
    });
    await expect(
      createConversation(sql, owner, ws, { campaignId: campaign.id }),
    ).rejects.toMatchObject({ httpStatus: 409 });
    expect(
      (await getConversationDetail(sql, owner, ws, conv.id)).conversation.campaign?.status,
    ).toBe('archived');
    await sql`delete from public.campaigns where id = ${campaign.id}`;
    await expect(getConversationDetail(sql, owner, ws, conv.id)).rejects.toMatchObject({
      httpStatus: 404,
    });
  });

  it('SQL guards: proposals need an AI reply and evidence; questions stay in scope', async () => {
    const campaign = await newCampaign(owner);
    const conv = await createConversation(sql, owner, ws, { campaignId: campaign.id });
    await sendAgentMessage(deps(owner, unconfigured), ws, conv.id, 'hi');
    const [notice] = await sql<{ id: string }[]>`
      select id from public.agent_messages where conversation_id = ${conv.id} and kind = 'notice'`;
    const call = (fn: (tx: never) => Promise<unknown>) => withUserContext(sql, owner, fn as never);
    await expect(
      call(
        (tx: never) => (tx as Sql)`select private.add_agent_proposals(${conv.id}, ${notice!.id},
        ${(tx as Sql).json([{ statement: 'x', kind: 'note', evidence: 'x', confidence: 0.5 }] as never)})`,
      ),
    ).rejects.toMatchObject({ message: 'invalid_proposal' });
    await expect(
      call(
        (
          tx: never,
        ) => (tx as Sql)`select private.add_agent_clarifications(${conv.id}, ${notice!.id},
        ${(tx as Sql).json([{ key: 'k', label: 'K', question: 'Q?', saveTarget: 'profile_fact', saveKind: 'name', generatedBy: 'ai' }] as never)})`,
      ),
    ).rejects.toMatchObject({ message: 'invalid_clarification' });
    await expect(
      call(
        (tx: never) =>
          (tx as Sql)`select private.append_agent_message(${conv.id}, 'assistant', 'reply', 'fake', '{}'::jsonb, 'ai', null, null, null)`,
      ),
    ).rejects.toMatchObject({ message: 'invalid_message' });
  });
  it('routes a request into an audited execution plan, private Activity records, and failure-independent specialist steps', async () => {
    const conv = await createConversation(sql, owner, ws, {});
    const ai = scripted((req) => req.tools ? { text: 'no tools' } : { data: turn({
      objective: 'Find frontend jobs and match them with my CV',
      reply: 'I checked the information available. Opportunity discovery and matching are not implemented yet.',
    }) });
    await sendAgentMessage(deps(owner, ai), ws, conv.id, 'Find frontend jobs and match them with my CV');
    const history = await listAgentExecutions(sql, owner, ws);
    expect(history).toHaveLength(1);
    expect(history[0]!.steps.map((s) => [s.specialist, s.status])).toEqual([
      ['context', 'completed'], ['discovery', 'unavailable'], ['cv_intelligence', 'unavailable'], ['matching', 'unavailable'],
    ]);
    expect(await listAgentExecutions(sql, member, ws)).toEqual([]);
    await expect(listAgentExecutions(sql, outsider, ws)).rejects.toMatchObject({
      details: { reason: 'workspace_not_found' },
    });
    const audit = await sql<{ action: string }[]>`select action from public.audit_logs where workspace_id = ${ws} and action = 'agent.execution_planned'`;
    expect(audit.length).toBeGreaterThan(0);
  });
