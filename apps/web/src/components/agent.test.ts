import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentDetail } from './agent';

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
vi.mock('@/lib/client/api', () => ({ api: vi.fn() }));

const { backendData } = vi.hoisted(() => ({ backendData: vi.fn() }));
vi.mock('@/lib/server/backend', () => ({ backendData }));
vi.mock('@/lib/server/viewer', () => ({
  requireAppViewer: vi.fn(async () => ({
    active: { workspaceId: '11111111-1111-4111-8111-111111111111', name: 'Acme' },
  })),
}));

const { AgentChat, AgentHome, ChatSkeleton, composerKeyAction, SUGGESTED_PROMPTS } =
  await import('./agent');
const { default: AgentPage } = await import('@/app/app/agent/page');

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
    ...overrides,
  } as AgentDetail;
}

const render = (el: Parameters<typeof renderToStaticMarkup>[0]) => renderToStaticMarkup(el);

describe('composer keyboard', () => {
  it('Enter sends, Shift+Enter and IME composition insert a new line', () => {
    expect(composerKeyAction({ key: 'Enter', shiftKey: false })).toBe('send');
    expect(composerKeyAction({ key: 'Enter', shiftKey: true })).toBe('newline');
    expect(composerKeyAction({ key: 'Enter', shiftKey: false, isComposing: true })).toBe('newline');
    expect(composerKeyAction({ key: 'a', shiftKey: false })).toBeNull();
  });
});

describe('agent page (new chat)', () => {
  beforeEach(() => {
    backendData.mockReset();
  });

  it('renders only the chat: no conversation list even when conversations exist', async () => {
    backendData.mockImplementation(async (path: string) =>
      path.endsWith('/agent/conversations')
        ? {
            aiConfigured: true,
            conversations: [
              {
                id: CONV,
                workspaceId: WS,
                title: 'Old thread',
                campaign: null,
                messageCount: 4,
                lastMessageAt: null,
                createdAt: '2026-12-20T00:00:00.000Z',
              },
            ],
          }
        : { campaigns: [{ id: 'c1', name: 'Frontend roles' }] },
    );
    const html = render(await AgentPage({ searchParams: Promise.resolve({}) }));
    expect(html).not.toContain('Your conversations');
    expect(html).not.toContain('Old thread');
    expect(html).not.toContain(`/app/agent/${CONV}`);
    expect(html).toContain('data-agent-chat');
    expect(html).toContain('id="agent-message"');
    expect(html).toContain('Campaign: Frontend roles');
  });

  it('pre-selects a campaign passed in the URL', async () => {
    backendData.mockImplementation(async (path: string) =>
      path.endsWith('/agent/conversations')
        ? { aiConfigured: true, conversations: [] }
        : { campaigns: [{ id: 'c1', name: 'Frontend roles' }] },
    );
    const html = render(await AgentPage({ searchParams: Promise.resolve({ campaign: 'c1' }) }));
    expect(html).toMatch(/<option value="c1" selected="">/);
    expect(html).toContain('Ask about Frontend roles');
  });
});

describe('empty state', () => {
  it('welcomes the user with suggested prompts and an accessible composer', () => {
    const html = render(
      createElement(AgentHome, { workspaceId: WS, campaigns: [], aiConfigured: true }),
    );
    expect(html).toContain('How can ZUILT help today?');
    expect(html).toContain('aria-label="Suggested prompts"');
    for (const p of SUGGESTED_PROMPTS) expect(html).toContain(p.title);
    expect(html).toContain('<label for="agent-message" class="sr-only">Message ZUILT</label>');
    expect(html).toContain('aria-describedby="agent-composer-hint"');
    expect(html).toContain('Enter to send · Shift + Enter for a new line');
    // Nothing typed yet: the send button is disabled, and there is no stop button.
    expect(html).toMatch(/<button type="submit" disabled=""[^>]*aria-label="Send message"/);
    expect(html).not.toContain('Stop waiting');
  });

  it('says so when the assistant AI is not configured', () => {
    const html = render(
      createElement(AgentHome, { workspaceId: WS, campaigns: [], aiConfigured: false }),
    );
    expect(html).toContain('not configured on this deployment');
  });

  it('a thread with no messages shows the welcome too', () => {
    const html = render(
      createElement(AgentChat, { workspaceId: WS, initial: detail({ messages: [] }) }),
    );
    expect(html).toContain('How can ZUILT help today?');
  });
});

describe('conversation thread', () => {
  it('shows the messages, a New chat button and no conversation list', () => {
    const html = render(createElement(AgentChat, { workspaceId: WS, initial: detail() }));
    expect(html).toContain('<h1');
    expect(html).toContain('Job search plan');
    expect(html).toContain('Help me plan my search');
    expect(html).toMatch(/<a[^>]*aria-label="New chat" href="\/app\/agent">/);
    expect(html).not.toContain('Your conversations');
    expect(html).not.toContain('← Conversations');
    expect(html).toContain('role="log"');
  });

  it('renders assistant replies as markdown but user text as typed', () => {
    const html = render(
      createElement(AgentChat, {
        workspaceId: WS,
        initial: detail({
          messages: [
            {
              id: 'u',
              role: 'user',
              kind: 'chat',
              content: '**not bold** <b>x</b>',
              generatedBy: 'user',
              payload: {},
              createdAt: '2026-12-27T09:00:00.000Z',
            },
            detail().messages[1]!,
          ],
        } as Partial<AgentDetail>),
      }),
    );
    expect(html).toContain('<strong class="font-semibold text-ink">Pick</strong>');
    expect(html).toMatch(/<ul[^>]*list-disc/);
    expect(html).toContain('**not bold** &lt;b&gt;x&lt;/b&gt;');
  });

  it('flags open checks on the details button', () => {
    const html = render(createElement(AgentChat, { workspaceId: WS, initial: detail() }));
    expect(html).toContain('Conversation details, 1 check need attention');
  });

  it('archived campaign conversations are read-only (no composer)', () => {
    const base = detail();
    const html = render(
      createElement(AgentChat, {
        workspaceId: WS,
        initial: {
          ...base,
          conversation: {
            ...base.conversation,
            campaign: { id: 'c1', name: 'Old', status: 'archived' },
          },
        },
      }),
    );
    expect(html).toContain('read-only');
    expect(html).not.toContain('id="agent-message"');
  });

  it('a campaign thread starts new chats in the same campaign', () => {
    const base = detail();
    const html = render(
      createElement(AgentChat, {
        workspaceId: WS,
        initial: {
          ...base,
          conversation: {
            ...base.conversation,
            campaign: { id: 'c1', name: 'Frontend', status: 'active' },
          },
        },
      }),
    );
    expect(html).toContain('href="/app/agent?campaign=c1"');
  });
});

describe('loading state', () => {
  it('has a labelled skeleton inside the chat frame', () => {
    const html = render(createElement(ChatSkeleton));
    expect(html).toContain('aria-label="Loading conversation"');
    expect(html).toContain('data-agent-chat');
  });
});
