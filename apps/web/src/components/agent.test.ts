import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ActionView } from '@zuilt/agent';
import type { AgentDetail } from './agent';
import type * as ClientApiModule from '@/lib/client/api';

type ClientApi = typeof ClientApiModule;

/**
 * Agent chat (redesign): the agent page is only the chat — no conversation list — with a
 * welcoming empty state, suggested prompts and a composer where Enter sends and
 * Shift+Enter inserts a new line. Rendered to HTML the way Next prerenders it.
 */

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
  redirect: vi.fn(),
  notFound: vi.fn(() => {
    throw new Error('NEXT_NOT_FOUND');
  }),
}));
vi.mock('@/lib/client/api', () => ({ api: vi.fn(), streamApi: vi.fn(), firstError: vi.fn() }));

const { backendData } = vi.hoisted(() => ({ backendData: vi.fn() }));
vi.mock('@/lib/server/backend', () => ({ backendData }));
vi.mock('@/lib/server/runtime', () => ({
  serverLogger: () => ({ warn: vi.fn(), error: vi.fn() }),
}));
vi.mock('@/lib/server/viewer', () => ({
  requireAppViewer: vi.fn(async () => ({
    active: { workspaceId: '11111111-1111-4111-8111-111111111111', name: 'Acme' },
  })),
}));

const { AgentChat, AgentHome, composerKeyAction, SUGGESTED_PROMPTS } = await import('./agent');
const { default: AgentPage } = await import('@/app/app/agent/page');
const { default: ConversationPage } = await import('@/app/app/agent/[conversationId]/page');
const { AppError } = await import('@zuilt/errors');
const { SseParser } = await vi.importActual<ClientApi>('@/lib/client/api');
const { applyStreamEvent, emptyLive } = await import('./agent-assistant');

const WS = '11111111-1111-4111-8111-111111111111';
const CONV = '22222222-2222-4222-8222-222222222222';

function detail(overrides: Partial<AgentDetail> = {}): AgentDetail {
  return {
    conversation: {
      id: CONV,
      workspaceId: WS,
      title: 'Job search plan',
      campaign: null,
      messageCount: 2,
      lastMessageAt: '2026-12-27T10:00:00.000Z',
      createdAt: '2026-12-27T09:00:00.000Z',
    },
    messages: [
      {
        id: 'm1',
        role: 'user',
        kind: 'chat',
        content: 'Help me plan my search',
        generatedBy: 'user',
        payload: {},
        createdAt: '2026-12-27T09:59:00.000Z',
      },
      {
        id: 'm2',
        role: 'assistant',
        kind: 'chat',
        content: 'Here is a plan:\n\n- **Pick** a target role\n- Update your CV',
        generatedBy: 'ai',
        payload: {},
        createdAt: '2026-12-27T10:00:00.000Z',
      },
    ],
    clarifications: [],
    suggestions: [],
    executions: [],
    assessment: {
      requirements: [
        {
          key: 'target_role',
          label: 'Target role',
          status: 'missing',
          blocking: true,
          detail: 'No target role yet.',
        },
      ],
      blocked: true,
    },
    aiConfigured: true,
    actions: [],
    memories: [],
    ...overrides,
  } as AgentDetail;
}

function action(overrides: Partial<ActionView> = {}): ActionView {
  return {
    id: 'a1',
    conversationId: CONV,
    tool: 'create_campaign',
    label: 'Create a campaign',
    summary: 'Create campaign “Frontend roles”',
    details: ['Target role: Frontend engineer', 'Location: Lagos'],
    status: 'proposed',
    authorization: null,
    automationMode: null,
    campaignId: null,
    applicationId: null,
    outcome: null,
    link: null,
    errorReason: null,
    createdAt: 'Sun 2026-12-27 11:00 AM WAT (UTC+01:00)',
    expiresAt: 'Mon 2026-12-28 11:00 AM WAT (UTC+01:00)',
    ...overrides,
  };
}

const html = (el: Parameters<typeof renderToStaticMarkup>[0]) => renderToStaticMarkup(el);

beforeEach(() => backendData.mockReset());

describe('new chat', () => {
  it('opens on a plain empty state with 3–4 starter prompts and the composer', () => {
    const out = html(createElement(AgentHome, { workspaceId: WS }));
    expect(SUGGESTED_PROMPTS.length).toBeGreaterThanOrEqual(3);
    expect(SUGGESTED_PROMPTS.length).toBeLessThanOrEqual(4);
    for (const p of SUGGESTED_PROMPTS) expect(out).toContain(p.title);
    expect(out).toContain('aria-label="Send a message"');
    expect(out).not.toMatch(/briefing|milestone|Soon/i);
  });

  it('the page reads nothing but the signed-in viewer (fast first paint)', async () => {
    const out = html(await AgentPage());
    expect(backendData).not.toHaveBeenCalled();
    expect(out).toContain('Suggested prompts');
  });
});

describe('thread: messages only', () => {
  it('shows the messages and none of the old work-plan, context or activity cards', () => {
    const out = html(
      createElement(AgentChat, {
        workspaceId: WS,
        initial: detail({
          executions: [
            {
              id: 'e1',
              status: 'running',
              steps: [{ specialist: 'context', status: 'running' }],
            } as never,
          ],
        }),
      }),
    );
    expect(out).toContain('Help me plan my search');
    expect(out).toMatch(/<strong[^>]*>Pick<\/strong>/);
    expect(out).not.toMatch(/Work plan|See all activity|Target role|Details|looked up/);
  });

  it('a proposed action has Confirm; once done it is one quiet line', () => {
    const proposed = html(
      createElement(AgentChat, {
        workspaceId: WS,
        initial: detail({
          messages: [
            ...detail().messages.slice(0, 1),
            { ...detail().messages[1]!, payload: { actionIds: ['a1'] } },
          ],
          actions: [action()],
        }),
      }),
    );
    expect(proposed).toContain('Confirm');
    expect(proposed).toContain('Not now');
    const done = html(
      createElement(AgentChat, {
        workspaceId: WS,
        initial: detail({
          messages: [
            ...detail().messages.slice(0, 1),
            { ...detail().messages[1]!, payload: { actionIds: ['a1'] } },
          ],
          actions: [action({ status: 'succeeded', outcome: 'Created the campaign.' })],
        }),
      }),
    );
    expect(done).toContain('Created the campaign.');
    expect(done).not.toContain('Confirm');
  });

  it('a thread reopened while its reply is still being written says so (it keeps going)', () => {
    const out = html(
      createElement(AgentChat, { workspaceId: WS, initial: detail({ running: true }) }),
    );
    expect(out).toContain('Still writing the reply');
  });
});

describe('send → stream → Confirm → reload', () => {
  it('folds the streamed events into one status line, then the text and the confirm card', () => {
    const parser = new SseParser();
    const events = parser.push(
      [
        'event: start\ndata: {"conversationId":"c","userMessageId":"u"}\n\n',
        'event: status\ndata: {"text":"Reading your profile…"}\n\n',
        ': ping\n\n',
        'event: status\ndata: {"text":"Thinking…"}\n\n',
      ].join(''),
    );
    let live = emptyLive('Create a data campaign');
    for (const e of events) live = applyStreamEvent(live, e);
    expect(live).toMatchObject({ started: true, status: 'Thinking…', text: '' });
    for (const e of parser.push(
      `event: delta\ndata: {"text":"I can create it."}\n\nevent: action\ndata: ${JSON.stringify({ action: action() })}\n\nevent: done\ndata: {"content":"I can create it — confirm below.","outcome":{"status":"replied"}}\n\n`,
    ))
      live = applyStreamEvent(live, e);
    expect(live).toMatchObject({
      done: true,
      status: null,
      text: 'I can create it — confirm below.',
    });
    expect(live.actions.map((a) => a.id)).toEqual(['a1']);
  });

  it('after Confirm, reloading the thread renders (regression: permanent 500)', async () => {
    // The shape the API returns after a confirmed create_campaign: the reply with its
    // action, the "Done —" notice, open rule questions and a finished background step.
    const after = detail({
      messages: [
        detail().messages[0]!,
        {
          ...detail().messages[1]!,
          payload: {
            actionIds: ['a1'],
            toolsUsed: ['create_campaign'],
            orchestration: {
              executionId: 'e1',
              steps: [{ specialist: 'context', status: 'queued' }],
            },
            removedClaims: [],
          },
        },
        {
          id: 'm3',
          role: 'assistant',
          kind: 'notice',
          content: 'Done — Created the campaign “Data roles”. It starts on Ask first.',
          generatedBy: 'system',
          payload: { actionId: 'a1', actionStatus: 'succeeded' },
          createdAt: '2026-12-29T11:00:00.000Z',
        },
      ] as AgentDetail['messages'],
      actions: [
        action({
          status: 'succeeded',
          authorization: 'user_confirmed',
          outcome: 'Created the campaign “Data roles”.',
          link: '/app/campaigns/33333333-3333-4333-8333-333333333333',
        }),
      ],
      clarifications: [{ id: 'q1', askedInMessageId: 'm2', status: 'open' } as never],
      executions: [{ id: 'e1', status: 'succeeded', steps: [] } as never],
    });
    backendData.mockResolvedValueOnce(after);
    const page = await ConversationPage({ params: Promise.resolve({ conversationId: CONV }) });
    const out = html(page);
    expect(out).toContain('Done — Created the campaign');
    expect(out).not.toContain('Confirm');
  });

  it('a thread the server cannot read still opens (the browser loads it), never an error page', async () => {
    backendData.mockRejectedValueOnce(new AppError('UPSTREAM_ERROR', 'down'));
    const page = await ConversationPage({ params: Promise.resolve({ conversationId: CONV }) });
    expect(html(page)).toContain('Opening chat');
  });

  it('a thread that does not exist is a 404', async () => {
    backendData.mockRejectedValueOnce(new AppError('NOT_FOUND', 'nope'));
    await expect(
      ConversationPage({ params: Promise.resolve({ conversationId: CONV }) }),
    ).rejects.toThrow('NEXT_NOT_FOUND');
  });
});

describe('composer keys', () => {
  it('Enter sends; Shift+Enter and IME composition insert a new line', () => {
    expect(composerKeyAction({ key: 'Enter', shiftKey: false })).toBe('send');
    expect(composerKeyAction({ key: 'Enter', shiftKey: true })).toBe('newline');
    expect(composerKeyAction({ key: 'Enter', shiftKey: false, isComposing: true })).toBe('newline');
    expect(composerKeyAction({ key: 'a', shiftKey: false })).toBeNull();
  });
});

describe('attach a CV', () => {
  it('the new-chat composer has an attach button that takes a PDF or Word file', () => {
    const out = html(createElement(AgentHome, { workspaceId: WS }));
    expect(out).toContain('aria-label="Attach your CV (PDF or Word)"');
    expect(out).toContain('type="file"');
    expect(out).toContain('accept=".pdf,.docx,');
  });

  it('a thread composer has the attach button too', () => {
    const open = html(createElement(AgentChat, { workspaceId: WS, initial: detail() }));
    expect(open).toContain('aria-label="Attach your CV (PDF or Word)"');
  });
});
