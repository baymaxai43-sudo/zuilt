/**
 * M6 API route tests: real handlers + real Postgres (RLS) + in-memory auth + a TEST-ONLY
 * scripted AI provider (no live model). Runs only with TEST_DATABASE_URL.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AiProvider } from '@zuilt/ai';
import { TestOnlyScriptedAiProvider } from '@zuilt/ai/testing';
import { loadServerEnv } from '@zuilt/config';
import { createTestDatabase, type TestDatabase } from '@zuilt/db/testing';
import { UnconfiguredPortfolioAdapter } from '@zuilt/identity';
import { createLogger } from '@zuilt/logger';
import { FakeAuth } from '../test/fake-auth';
import { ORIGIN, TestBrowser } from '../test/browser';
import { createRoutes, type Routes } from './routes';

const baseUrl = process.env.TEST_DATABASE_URL;

describe.skipIf(!baseUrl)('agent routes (TEST_DATABASE_URL)', () => {
  let db: TestDatabase;
  let auth: FakeAuth;
  let routes: Routes;
  let ai: AiProvider;
  let seq = 0;

  const notConfigured = new TestOnlyScriptedAiProvider(() => ({ text: 'unused' }), false);
  // The assistant first remembers what the member said (a tool call), then answers.
  const replying = new TestOnlyScriptedAiProvider((req) =>
    req.messages.at(-1)?.role === 'tool'
      ? { text: 'Remote roles noted.' }
      : {
          toolCalls: [
            {
              name: 'remember',
              args: {
                statement: 'Remote roles only',
                kind: 'preference',
                evidence: 'remote roles only',
              },
            },
          ],
        },
  );

  async function signUp(label: string) {
    const email = `${label}-${++seq}@m6.test`;
    const browser = await auth.client(email);
    return { browser, email };
  }

  async function team() {
    const owner = await signUp('owner');
    const member = await signUp('member');
    const outsider = await signUp('outsider');
    const ws = (await owner.browser.call(routes.createWorkspace, { body: { name: 'Ada' } })).body
      .data.workspace.workspaceId as string;
    const inv = await owner.browser.call(routes.createInvitation, {
      params: { workspaceId: ws },
      body: { email: member.email, role: 'member' },
    });
    const token = new URL(inv.body.data.inviteUrl).pathname.split('/').pop()!;
    await member.browser.call(routes.acceptInvitation, { body: { token } });
    await outsider.browser.call(routes.createWorkspace, { body: { name: 'Other' } });
    return { ws, owner, member, outsider };
  }

  beforeAll(async () => {
    db = await createTestDatabase(baseUrl!, 'm6routes');
    auth = new FakeAuth(() => db.sql);
    ai = notConfigured;
    const env = loadServerEnv({ APP_URL: 'http://localhost:3000', LOG_LEVEL: 'silent' });
    routes = createRoutes({
      logger: () => createLogger({ level: 'silent' }),
      env: () => env,
      sql: () => db.sql,
      auth: (request) => auth.gateway(request),
      allowedOrigins: () => [ORIGIN],
      identity: () => ({
        ai,
        portfolio: { adapter: new UnconfiguredPortfolioAdapter() },
        storage: () => null,
      }),
    });
  }, 60_000);

  afterAll(async () => {
    await db?.drop();
  });

  it('rejects unauthenticated access to every M6 route', async () => {
    const anon = new TestBrowser();
    const w = { workspaceId: crypto.randomUUID() };
    const c = { ...w, conversationId: crypto.randomUUID() };
    const q = { ...c, clarificationId: crypto.randomUUID() };
    const calls = [
      anon.call(routes.agentStatus, { params: w }),
      anon.call(routes.listAgentExecutions, { params: w }),
      anon.call(routes.listConversations, { params: w }),
      anon.call(routes.createConversation, { params: w, body: {} }),
      anon.call(routes.getConversation, { params: c }),
      anon.call(routes.renameConversation, { method: 'PATCH', params: c, body: { title: 'x' } }),
      anon.call(routes.deleteConversation, { method: 'DELETE', params: c }),
      anon.call(routes.postAgentMessage, { params: c, body: { content: 'hi' } }),
      anon.call(routes.answerClarification, { params: q, body: { answer: 'x' } }),
      anon.call(routes.dismissClarification, { params: q, body: {} }),
      anon.call(routes.confirmCampaignContext, {
        params: { ...w, campaignId: crypto.randomUUID(), entryId: crypto.randomUUID() },
        body: {},
      }),
    ];
    for (const res of await Promise.all(calls)) expect(res.status).toBe(401);
  });

  it('full flow through the API: not configured, answers saved at scope, then an AI reply', async () => {
    const { ws, owner, member, outsider } = await team();
    const w = { workspaceId: ws };

    expect((await owner.browser.call(routes.agentStatus, { params: w })).body.data).toMatchObject({
      aiConfigured: false,
      rateLimits: { perUserPerMinute: 6 },
    });

    const campaign = (
      await owner.browser.call(routes.createCampaign, {
        params: w,
        body: { name: 'Remote frontend', targetRole: 'Frontend Developer' },
      })
    ).body.data.campaign;
    const created = await owner.browser.call(routes.createConversation, {
      params: w,
      body: { campaignId: campaign.id },
    });
    expect(created.status).toBe(201);
    const c = { ...w, conversationId: created.body.data.conversation.id as string };

    // Validation and cross-site protection.
    expect(
      (await owner.browser.call(routes.postAgentMessage, { params: c, body: { content: ' ' } }))
        .status,
    ).toBe(400);
    expect(
      (
        await owner.browser.call(routes.postAgentMessage, {
          params: c,
          body: { content: 'x', extra: 1 },
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await owner.browser.call(routes.postAgentMessage, {
          params: c,
          body: { content: 'hi' },
          headers: { origin: 'https://evil.example' },
        })
      ).status,
    ).toBe(403);

    const sent = await owner.browser.call(routes.postAgentMessage, {
      params: c,
      body: { content: 'I want remote roles only' },
    });
    expect(sent.status).toBe(201);
    expect(sent.body.data.outcome.status).toBe('not_configured');
    expect(sent.body.data.aiConfigured).toBe(false);
    expect(sent.body.data.messages.map((m: { generatedBy: string }) => m.generatedBy)).toEqual([
      'user',
      'rules',
    ]);
    const salary = sent.body.data.clarifications.find(
      (q: { key: string }) => q.key === 'salary_expectation',
    );
    expect(salary).toMatchObject({ savesTo: 'campaign context', status: 'open' });
    expect(sent.body.data.assessment.requirements.length).toBeGreaterThan(3);

    // Privacy: other members and outsiders get 404.
    expect((await member.browser.call(routes.getConversation, { params: c })).status).toBe(404);
    expect((await outsider.browser.call(routes.getConversation, { params: c })).status).toBe(404);
    expect(
      (await member.browser.call(routes.listConversations, { params: w })).body.data.conversations,
    ).toEqual([]);
    expect(
      (
        await member.browser.call(routes.answerClarification, {
          params: { ...c, clarificationId: salary.id },
          body: { answer: '1' },
        })
      ).status,
    ).toBe(404);

    const answered = await owner.browser.call(routes.answerClarification, {
      params: { ...c, clarificationId: salary.id },
      body: { answer: '60k EUR per year' },
    });
    expect(answered.status).toBe(200);
    expect(answered.body.data.saved.target).toBe('campaign_context');
    expect(
      answered.body.data.assessment.requirements.find(
        (r: { key: string }) => r.key === 'salary_expectation',
      ).status,
    ).toBe('satisfied');
    const campaignView = await owner.browser.call(routes.getCampaign, {
      params: { ...w, campaignId: campaign.id },
    });
    expect(campaignView.body.data.context.map((x: { body: string }) => x.body)).toEqual([
      'Salary expectation: 60k EUR per year',
    ]);
    const loc = answered.body.data.clarifications.find(
      (q: { key: string }) => q.key === 'target_location',
    );
    const dismissed = await owner.browser.call(routes.dismissClarification, {
      params: { ...c, clarificationId: loc.id },
      body: {},
    });
    expect(
      dismissed.body.data.clarifications.find((q: { id: string }) => q.id === loc.id).status,
    ).toBe('dismissed');

    // Now with a (scripted, test-only) AI provider.
    ai = replying;
    const replied = await owner.browser.call(routes.postAgentMessage, {
      params: c,
      body: { content: 'Please note: remote roles only.' },
    });
    expect(replied.body.data.outcome.status).toBe('replied');
    expect(replied.body.data.messages.at(-1)).toMatchObject({
      generatedBy: 'ai',
      content: 'Remote roles noted.',
    });
    // The member's stated preference is remembered (their words as evidence), privately.
    expect(replied.body.data.memories).toMatchObject([
      { body: 'Remote roles only', evidence: 'remote roles only', source: 'chat' },
    ]);
    expect(replied.body.data.messages.at(-1).payload.memoryIds).toHaveLength(1);
    expect(
      (await member.browser.call(routes.listAgentMemories, { params: w })).body.data.memories,
    ).toEqual([]);

    const renamed = await owner.browser.call(routes.renameConversation, {
      method: 'PATCH',
      params: c,
      body: { title: 'Remote search' },
    });
    expect(renamed.body.data.conversation.title).toBe('Remote search');
    const list = await owner.browser.call(routes.listConversations, {
      params: w,
      path: `/api/workspaces/${ws}/agent/conversations?campaignId=${campaign.id}`,
    });
    expect(list.body.data.conversations.map((x: { id: string }) => x.id)).toEqual([
      c.conversationId,
    ]);
    expect(
      (await owner.browser.call(routes.deleteConversation, { method: 'DELETE', params: c })).status,
    ).toBe(200);
    expect((await owner.browser.call(routes.getConversation, { params: c })).status).toBe(404);
    ai = notConfigured;
  });

  it('rate limiting answers 429 with the standard envelope', async () => {
    const { ws, owner } = await team();
    ai = replying;
    const conv = await owner.browser.call(routes.createConversation, {
      params: { workspaceId: ws },
      body: {},
    });
    const c = { workspaceId: ws, conversationId: conv.body.data.conversation.id };
    for (let i = 0; i < 6; i++) {
      expect(
        (
          await owner.browser.call(routes.postAgentMessage, {
            params: c,
            body: { content: `m${i}` },
          })
        ).status,
      ).toBe(201);
    }
    const limited = await owner.browser.call(routes.postAgentMessage, {
      params: c,
      body: { content: 'more' },
    });
    expect(limited.status).toBe(429);
    expect(limited.body.error).toMatchObject({
      code: 'RATE_LIMITED',
      details: { reason: 'rate_limited' },
    });
    ai = notConfigured;
  });

  it('M7: a reply carries its work plan; Activity lists it for the requester only', async () => {
    const { ws, owner, member, outsider } = await team();
    ai = replying;
    const w = { workspaceId: ws };
    const conv = await owner.browser.call(routes.createConversation, { params: w, body: {} });
    const c = { ...w, conversationId: conv.body.data.conversation.id as string };
    const sent = await owner.browser.call(routes.postAgentMessage, {
      params: c,
      body: { content: 'Find remote jobs that match my CV' },
    });
    expect(sent.status).toBe(201);
    expect(sent.body.data.executions).toHaveLength(1);
    const execution = sent.body.data.executions[0];
    expect(
      execution.steps.map((s: { specialist: string; status: string }) => [s.specialist, s.status]),
    ).toEqual([
      ['context', 'queued'],
      ['discovery', 'queued'],
      ['cv_intelligence', 'queued'],
      ['matching', 'queued'],
    ]);

    const mine = await owner.browser.call(routes.listAgentExecutions, { params: w });
    expect(mine.status).toBe(200);
    expect(mine.body.data.executions.map((e: { id: string }) => e.id)).toEqual([execution.id]);
    const theirs = await member.browser.call(routes.listAgentExecutions, { params: w });
    expect(theirs.body.data.executions).toEqual([]);
    const outside = await outsider.browser.call(routes.listAgentExecutions, { params: w });
    expect(outside.status).toBe(404);
    ai = notConfigured;
  });
  it('outreach settings: anyone in the workspace reads the daily limit; only the owner changes it', async () => {
    const { ws, owner, member, outsider } = await team();
    const w = { workspaceId: ws };
    const read = await member.browser.call(routes.getOutreachSettings, { params: w });
    expect(read.status).toBe(200);
    expect(read.body.data.settings).toEqual({
      dailyEmailCap: 20,
      canEditCap: false,
      manualApproval: false,
      canEditManualApproval: false,
    });
    expect(
      (
        await member.browser.call(routes.updateOutreachSettings, {
          method: 'PATCH',
          params: w,
          body: { manualApproval: true },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await member.browser.call(routes.updateOutreachSettings, {
          method: 'PATCH',
          params: w,
          body: { dailyEmailCap: 5 },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await owner.browser.call(routes.updateOutreachSettings, {
          method: 'PATCH',
          params: w,
          body: { dailyEmailCap: 0 },
        })
      ).status,
    ).toBe(400);
    const changed = await owner.browser.call(routes.updateOutreachSettings, {
      method: 'PATCH',
      params: w,
      body: { dailyEmailCap: 8 },
    });
    expect(changed.status).toBe(200);
    expect(changed.body.data.settings).toEqual({
      dailyEmailCap: 8,
      canEditCap: true,
      manualApproval: false,
      canEditManualApproval: true,
    });
    const manual = await owner.browser.call(routes.updateOutreachSettings, {
      method: 'PATCH',
      params: w,
      body: { manualApproval: true },
    });
    expect(manual.body.data.settings.manualApproval).toBe(true);
    expect((await outsider.browser.call(routes.getOutreachSettings, { params: w })).status).toBe(
      404,
    );
  });
});
