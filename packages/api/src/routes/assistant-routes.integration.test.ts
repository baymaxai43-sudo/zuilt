/**
 * Personal-assistant API routes: real handlers + real Postgres (RLS) + in-memory auth + a
 * TEST-ONLY scripted AI provider (no live model). Runs only with TEST_DATABASE_URL.
 * Covers the SSE stream (events, errors before the stream starts as JSON envelopes),
 * the Stop route (server-side cancel), confirm/cancel of actions, memory CRUD and the
 * briefing — with authentication, membership and per-member privacy.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AiProvider } from '@zuilt/ai';
import { TestOnlyScriptedAiProvider } from '@zuilt/ai/testing';
import { loadServerEnv } from '@zuilt/config';
import { createTestDatabase, type TestDatabase } from '@zuilt/db/testing';
import { UnconfiguredPortfolioAdapter } from '@zuilt/identity';
import { createLogger } from '@zuilt/logger';
import { createSpecialistJobHandler, SPECIALIST_RUNNERS } from '@zuilt/agent';
import { FakeAuth } from '../test/fake-auth';
import { API_ORIGIN, ORIGIN, TestBrowser } from '../test/browser';
import { createRoutes, type Routes } from './routes';

const baseUrl = process.env.TEST_DATABASE_URL;

interface SseEvent {
  event: string;
  data: Record<string, unknown>;
}

function parseSse(text: string): SseEvent[] {
  return text
    .split('\n\n')
    .map((block) => block.trim())
    .filter((block) => block.startsWith('event:'))
    .map((block) => {
      const [eventLine, dataLine] = block.split('\n');
      return {
        event: eventLine!.slice('event: '.length),
        data: JSON.parse(dataLine!.slice('data: '.length)) as Record<string, unknown>,
      };
    });
}

describe.skipIf(!baseUrl)('assistant routes (TEST_DATABASE_URL)', () => {
  let db: TestDatabase;
  let auth: FakeAuth;
  let routes: Routes;
  let ai: AiProvider;
  let seq = 0;

  async function signUp(label: string) {
    const email = `${label}-${++seq}@pa-routes.test`;
    return { browser: await auth.client(email), email };
  }

  async function team() {
    const owner = await signUp('owner');
    const member = await signUp('member');
    const ws = (await owner.browser.call(routes.createWorkspace, { body: { name: 'Ada' } })).body
      .data.workspace.workspaceId as string;
    const inv = await owner.browser.call(routes.createInvitation, {
      params: { workspaceId: ws },
      body: { email: member.email, role: 'member' },
    });
    const token = new URL(inv.body.data.inviteUrl).pathname.split('/').pop()!;
    await member.browser.call(routes.acceptInvitation, { body: { token } });
    return { ws, owner, member };
  }

  /** POST to the streaming route the way the web app does; returns status + parsed events. */
  async function stream(
    browser: TestBrowser,
    params: Record<string, string>,
    body: unknown,
    signal?: AbortSignal,
  ) {
    const response = await routes.streamAgentMessage(
      new Request(`${API_ORIGIN}/api/stream`, {
        method: 'POST',
        headers: {
          origin: ORIGIN,
          'content-type': 'application/json',
          ...(browser.token ? { authorization: `Bearer ${browser.token}` } : {}),
        },
        body: JSON.stringify(body),
        ...(signal ? { signal } : {}),
      }),
      { params: Promise.resolve(params) },
    );
    const text = await response.text();
    const isStream = (response.headers.get('content-type') ?? '').startsWith('text/event-stream');
    return {
      status: response.status,
      contentType: response.headers.get('content-type'),
      events: isStream ? parseSse(text) : [],
      json: isStream ? null : JSON.parse(text),
    };
  }

  beforeAll(async () => {
    db = await createTestDatabase(baseUrl!, 'paroutes');
    auth = new FakeAuth(() => db.sql);
    ai = new TestOnlyScriptedAiProvider(() => ({ text: 'unused' }), false);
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

  it('rejects unauthenticated access to every assistant route', async () => {
    const anon = new TestBrowser();
    const w = { workspaceId: crypto.randomUUID() };
    const c = { ...w, conversationId: crypto.randomUUID() };
    const results = await Promise.all([
      anon.call(routes.getAgentBriefing, { params: w }),
      anon.call(routes.listAgentMemories, { params: w }),
      anon.call(routes.addAgentMemory, { params: w, body: { body: 'x' } }),
      anon.call(routes.clearAgentMemories, { method: 'DELETE', params: w }),
      anon.call(routes.deleteAgentMemory, {
        method: 'DELETE',
        params: { ...w, memoryId: crypto.randomUUID() },
      }),
      anon.call(routes.confirmAgentAction, {
        params: { ...w, actionId: crypto.randomUUID() },
        body: {},
      }),
      anon.call(routes.cancelAgentAction, {
        params: { ...w, actionId: crypto.randomUUID() },
        body: {},
      }),
      anon.call(routes.cancelAgentTurn, { params: c, body: {} }),
    ]);
    for (const res of results) expect(res.status).toBe(401);
    expect((await stream(anon, c, { content: 'hi' })).status).toBe(401);
  });

  it('streams a turn as server-sent events; confirm runs the proposed action; errors before the stream are JSON', async () => {
    const { ws, owner, member } = await team();
    const w = { workspaceId: ws };
    const conv = await owner.browser.call(routes.createConversation, { params: w, body: {} });
    const c = { ...w, conversationId: conv.body.data.conversation.id as string };
    const note = await owner.browser.call(routes.addAgentMemory, {
      params: w,
      body: { body: 'Old note to forget' },
    });
    const memoryId = note.body.data.memory.id as string;
    ai = new TestOnlyScriptedAiProvider((req) =>
      req.messages.at(-1)?.role === 'tool'
        ? { text: 'Set up your search; confirm forgetting the note below.' }
        : {
            text: 'Checking. ',
            toolCalls: [
              { name: 'list_campaigns', args: {} },
              {
                name: 'create_campaign',
                args: {
                  name: 'Data roles',
                  targetRole: 'Data Analyst',
                  targetIndustry: 'Fintech',
                  targetLocation: 'Lagos, Nigeria',
                  workArrangements: ['remote', 'hybrid'],
                  employmentTypes: ['full_time'],
                  experienceLevel: 'junior',
                  targetCompanies: ['Paystack'],
                  excludedCompanies: [],
                  requiredSkills: ['SQL', 'Python'],
                  preferredSkills: ['Power BI'],
                  instructions: 'Prefer startups.',
                },
              },
              { name: 'forget_memory', args: { memoryId } },
            ],
          },
    );

    // Validation, origin and membership fail before any stream, as JSON.
    expect((await stream(owner.browser, c, { content: '' })).status).toBe(400);
    expect((await stream(member.browser, c, { content: 'hi' })).status).toBe(404);

    const res = await stream(owner.browser, c, { content: 'Create a data analyst campaign' });
    expect(res.status).toBe(200);
    expect(res.contentType).toBe('text/event-stream; charset=utf-8');
    const names = res.events.map((e) => e.event);
    expect(names[0]).toBe('start');
    expect(names.at(-1)).toBe('done');
    expect(names).toEqual(expect.arrayContaining(['delta', 'tool', 'action']));
    // A status line comes right after start, before any model text.
    expect(names[1]).toBe('status');
    expect(res.events[1]!.data).toMatchObject({ text: 'Reading your profile…' });
    const [created, action] = res.events
      .filter((e) => e.event === 'action')
      .map((e) => e.data.action as { id: string; status: string; tool: string });
    // Campaign = chat: the chat's search is set up at once; other changes wait for a confirm.
    expect(created).toMatchObject({ tool: 'create_campaign', status: 'succeeded' });
    expect(action!.status).toBe('proposed');
    expect(res.events.at(-1)!.data).toMatchObject({ outcome: { status: 'replied' } });

    const detail = await owner.browser.call(routes.getConversation, { params: c });
    expect(detail.body.data.actions).toMatchObject([
      { id: created!.id, status: 'succeeded' },
      { id: action!.id, status: 'proposed' },
    ]);
    expect(detail.body.data.conversation.campaign).toMatchObject({ name: 'Data roles' });
    expect(detail.body.data.running).toBe(false);

    // Only the member who owns it can confirm; it runs once.
    expect(
      (
        await member.browser.call(routes.confirmAgentAction, {
          params: { ...w, actionId: action!.id },
          body: {},
        })
      ).status,
    ).toBe(404);
    const confirmed = await owner.browser.call(routes.confirmAgentAction, {
      params: { ...w, actionId: action!.id },
      body: {},
    });
    expect(confirmed.status).toBe(200);
    expect(confirmed.body.data.action).toMatchObject({ status: 'succeeded' });
    const again = await owner.browser.call(routes.confirmAgentAction, {
      params: { ...w, actionId: action!.id },
      body: {},
    });
    expect(again.status).toBe(409);
    // Reloading the thread after a confirm must still work (regression: permanent 500).
    const reloaded = await owner.browser.call(routes.getConversation, { params: c });
    expect(reloaded.status).toBe(200);
    // …and still after the background step the turn queued has run (the worker's path).
    const handler = createSpecialistJobHandler({ sql: db.sql, runners: SPECIALIST_RUNNERS });
    const jobs = await db.sql<
      { id: string; type: string; payload: never; attempt: number; lease_token: string }[]
    >`select * from private.claim_background_jobs('test-worker', 20, 60)`;
    for (const job of jobs) {
      if (job.type !== 'agent.specialist') {
        await db.sql`select private.complete_background_job(${job.id}, ${job.lease_token})`;
        continue;
      }
      await handler.handle(
        {
          id: job.id,
          type: job.type,
          payload: job.payload,
          attempt: job.attempt,
          leaseToken: job.lease_token,
        },
        { signal: new AbortController().signal, log: () => {} },
      );
      await db.sql`select private.complete_background_job(${job.id}, ${job.lease_token})`;
    }
    const afterJobs = await owner.browser.call(routes.getConversation, { params: c });
    expect(afterJobs.status).toBe(200);
    expect(afterJobs.body.data.messages.at(-1)).toMatchObject({ kind: 'notice' });
    expect(reloaded.body.data.actions).toMatchObject([
      { id: created!.id, status: 'succeeded' },
      { id: action!.id, status: 'succeeded' },
    ]);
    expect(
      (
        await owner.browser.call(routes.cancelAgentAction, {
          params: { ...w, actionId: action!.id },
          body: {},
        })
      ).status,
    ).toBe(409);
    const campaigns = await owner.browser.call(routes.listCampaigns, { params: w });
    expect(campaigns.body.data.campaigns.map((x: { name: string }) => x.name)).toContain(
      'Data roles',
    );

    // Rate limit (6 turns a minute) answers 429 as JSON before streaming.
    ai = new TestOnlyScriptedAiProvider(() => ({ text: 'ok' }));
    let last = 0;
    for (let i = 0; i < 7; i++)
      last = (await stream(owner.browser, c, { content: `hi ${i}` })).status;
    expect(last).toBe(429);
  });

  it('Stop: the cancel route aborts the running turn on the server', async () => {
    const { ws, owner, member } = await team();
    const w = { workspaceId: ws };
    const conv = await owner.browser.call(routes.createConversation, { params: w, body: {} });
    const c = { ...w, conversationId: conv.body.data.conversation.id as string };
    const hanging = new TestOnlyScriptedAiProvider(() => ({ hang: true, text: 'Partial answer' }));
    ai = hanging;
    const pending = stream(owner.browser, c, { content: 'Long question' });
    // Stop once the reply is being written (the model was asked).
    for (let i = 0; i < 200 && hanging.requests.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    let cancelled = false;
    for (let i = 0; i < 50 && !cancelled; i++) {
      await new Promise((r) => setTimeout(r, 20));
      // Another member cannot stop it (their own conversation lookup 404s).
      expect(
        (await member.browser.call(routes.cancelAgentTurn, { params: c, body: {} })).status,
      ).toBe(404);
      cancelled = (await owner.browser.call(routes.cancelAgentTurn, { params: c, body: {} })).body
        .data.cancelled;
    }
    expect(cancelled).toBe(true);
    const res = await pending;
    expect(res.events.at(-1)).toMatchObject({
      event: 'done',
      data: { outcome: { status: 'cancelled' }, content: 'Partial answer' },
    });
    expect(
      (await owner.browser.call(routes.cancelAgentTurn, { params: c, body: {} })).body.data,
    ).toEqual({ cancelled: false });

    // Closing the connection (a reload) does NOT cancel: the turn keeps running on the
    // server until it finishes or the member presses Stop.
    const closing = new AbortController();
    ai = new TestOnlyScriptedAiProvider(() => ({ hang: true }));
    const viaSignal = stream(owner.browser, c, { content: 'Another' }, closing.signal);
    await new Promise((r) => setTimeout(r, 100));
    closing.abort();
    // The client stopped reading; the server keeps the turn going (do not wait on the read).
    const settled = viaSignal.catch(() => null);
    await new Promise((r) => setTimeout(r, 100));
    const still = await owner.browser.call(routes.getConversation, { params: c });
    expect(still.body.data.running).toBe(true);
    // The recent-chats list marks it as working.
    const recent = await owner.browser.call(routes.listConversations, {
      params: w,
      path: '/api/test?limit=5',
    });
    expect(recent.status).toBe(200);
    expect(recent.body.data.conversations).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: c.conversationId, running: true })]),
    );
    let stopped = false;
    for (let i = 0; i < 50 && !stopped; i++) {
      stopped = (await owner.browser.call(routes.cancelAgentTurn, { params: c, body: {} })).body
        .data.cancelled;
      if (!stopped) await new Promise((r) => setTimeout(r, 20));
    }
    expect(stopped).toBe(true);
    await settled;
    for (let i = 0; i < 50; i++) {
      const d = await owner.browser.call(routes.getConversation, { params: c });
      if (!d.body.data.running) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    const d = await owner.browser.call(routes.getConversation, { params: c });
    expect(d.body.data.running).toBe(false);
    expect(d.body.data.messages.at(-1).payload).toMatchObject({ stopped: true });
  }, 20_000);

  it('memory routes: add, list, delete, clear — private per member', async () => {
    const { ws, owner, member } = await team();
    const w = { workspaceId: ws };
    const added = await owner.browser.call(routes.addAgentMemory, {
      params: w,
      body: { kind: 'constraint', body: 'No relocation' },
    });
    expect(added.status).toBe(201);
    expect(
      (await owner.browser.call(routes.addAgentMemory, { params: w, body: { body: '' } })).status,
    ).toBe(400);
    const id = added.body.data.memory.id as string;
    expect(
      (await owner.browser.call(routes.listAgentMemories, { params: w })).body.data.memories,
    ).toMatchObject([{ id, kind: 'constraint', body: 'No relocation', source: 'settings' }]);
    expect(
      (await member.browser.call(routes.listAgentMemories, { params: w })).body.data.memories,
    ).toEqual([]);
    expect(
      (
        await member.browser.call(routes.deleteAgentMemory, {
          method: 'DELETE',
          params: { ...w, memoryId: id },
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await owner.browser.call(routes.deleteAgentMemory, {
          method: 'DELETE',
          params: { ...w, memoryId: id },
        })
      ).status,
    ).toBe(200);
    await owner.browser.call(routes.addAgentMemory, { params: w, body: { body: 'A' } });
    await owner.browser.call(routes.addAgentMemory, { params: w, body: { body: 'B' } });
    const cleared = await owner.browser.call(routes.clearAgentMemories, {
      method: 'DELETE',
      params: w,
    });
    expect(cleared.body.data.deleted).toBe(2);
    const outsider = await signUp('outsider');
    expect((await outsider.browser.call(routes.listAgentMemories, { params: w })).status).toBe(404);
  });

  it('briefing route: computed from the member’s records, optionally for one campaign', async () => {
    const { ws, owner } = await team();
    const w = { workspaceId: ws };
    const empty = await owner.browser.call(routes.getAgentBriefing, { params: w });
    expect(empty.body.data.briefing).toMatchObject({
      scope: { type: 'workspace' },
      pendingApprovals: [],
      cvCount: 0,
      nextSteps: [{ label: 'Add your CV' }, { label: 'Start a campaign' }],
    });
    const campaign = (
      await owner.browser.call(routes.createCampaign, {
        params: w,
        body: { name: 'Remote', targetRole: 'Engineer' },
      })
    ).body.data.campaign;
    const scoped = await owner.browser.call(routes.getAgentBriefing, {
      params: w,
      path: `/api/workspaces/${ws}/agent/briefing?campaignId=${campaign.id}`,
    });
    expect(scoped.body.data.briefing.campaigns).toMatchObject([{ name: 'Remote' }]);
    const bad = await owner.browser.call(routes.getAgentBriefing, {
      params: w,
      path: `/api/workspaces/${ws}/agent/briefing?campaignId=nope`,
    });
    expect(bad.status).toBe(400);
  });
});
