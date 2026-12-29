import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ActionView, Briefing, MemoryView } from '@zuilt/agent';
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

function memory(overrides: Partial<MemoryView> = {}): MemoryView {
  return {
    id: 'mem1',
    kind: 'preference',
    body: 'Prefers remote roles',
    evidence: 'I only want remote work',
    source: 'chat',
    conversationId: CONV,
    createdAt: 'Sun 2026-12-27 11:00 AM WAT (UTC+01:00)',
    ...overrides,
  };
}

function briefing(overrides: Partial<Briefing> = {}): Briefing {
  return {
    generatedAt: 'Sun 2026-12-27 11:00 AM WAT (UTC+01:00)',
    scope: { type: 'workspace' },
    pendingApprovals: [
      {
        id: 'ap1',
        applicationId: 'app1',
        actionType: 'submit_application',
        opportunityTitle: 'Frontend engineer',
        company: 'Acme',
        campaignName: 'Frontend roles',
        requestedAt: 'Sun 2026-12-27 10:00 AM WAT (UTC+01:00)',
      },
    ],
    followUps: [],
    draftsToFinish: [],
    readyToApply: [],
    campaigns: [
      {
        id: 'c1',
        name: 'Frontend roles',
        status: 'active',
        automation: 'Ask first',
        autopilot: false,
        opportunities: 3,
        applications: 1,
      },
    ],
    cvCount: 1,
    nextSteps: [{ label: 'Review 1 approval', prompt: 'What is waiting for my approval?' }],
    ...overrides,
  };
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
    // The briefing is workspace-wide, so a campaign-scoped chat does not show it.
    expect(html).not.toContain('Your briefing');
  });

  it('opens with the briefing from the backend', async () => {
    backendData.mockImplementation(async (path: string) => {
      if (path.endsWith('/agent/conversations')) return { aiConfigured: true, conversations: [] };
      if (path.endsWith('/agent/briefing')) return { briefing: briefing() };
      return { campaigns: [{ id: 'c1', name: 'Frontend roles' }] };
    });
    const html = render(await AgentPage({ searchParams: Promise.resolve({}) }));
    expect(backendData).toHaveBeenCalledWith(`/api/workspaces/${WS}/agent/briefing`);
    expect(html).toContain('aria-label="Your briefing"');
    expect(html).toContain('waiting for your approval');
    expect(html).toContain('1 active campaign · all on Ask first');
    expect(html).toContain('Review 1 approval');
  });

  it('still renders the chat when the briefing cannot be loaded', async () => {
    backendData.mockImplementation(async (path: string) => {
      if (path.endsWith('/agent/conversations')) return { aiConfigured: true, conversations: [] };
      if (path.endsWith('/agent/briefing')) throw new Error('backend down');
      return { campaigns: [] };
    });
    const html = render(await AgentPage({ searchParams: Promise.resolve({}) }));
    expect(html).toContain('id="agent-message"');
    expect(html).not.toContain('Your briefing');
  });
});

describe('briefing', () => {
  it('lists only what is waiting, names Autopilot campaigns and offers next steps', () => {
    const html = render(
      createElement(AgentHome, {
        workspaceId: WS,
        campaigns: [],
        aiConfigured: true,
        briefing: briefing({
          campaigns: [
            { ...briefing().campaigns[0]!, autopilot: true, automation: 'Autopilot (limited)' },
          ],
        }),
      }),
    );
    expect(html).toContain('<strong class="font-semibold">1</strong> waiting for your approval');
    expect(html).not.toContain('due a follow-up');
    expect(html).toContain('Autopilot on for Frontend roles');
    expect(html).toContain('aria-label="Suggested next steps"');
  });

  it('says so when nothing is waiting', () => {
    const html = render(
      createElement(AgentHome, {
        workspaceId: WS,
        campaigns: [],
        aiConfigured: true,
        briefing: briefing({ pendingApprovals: [], campaigns: [], nextSteps: [] }),
      }),
    );
    expect(html).toContain('Nothing is waiting on you right now.');
    expect(html).not.toContain('Suggested next steps');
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
    expect(html).not.toContain('Stop the reply');
    expect(html).toContain('ZUILT asks before changing anything');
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

describe('assistant cards in the thread', () => {
  const withPayload = (payload: Record<string, unknown>) =>
    detail({
      messages: [
        detail().messages[0]!,
        { ...detail().messages[1]!, kind: 'reply', payload } as AgentDetail['messages'][number],
      ],
    });

  it('shows confirm cards and memory chips attached to the reply that made them', () => {
    const html = render(
      createElement(AgentChat, {
        workspaceId: WS,
        initial: {
          ...withPayload({ actionIds: ['a1'], memoryIds: ['mem1'] }),
          actions: [action()],
          memories: [memory()],
        },
      }),
    );
    expect(html).toContain('data-action-card');
    expect(html).toContain('Create campaign “Frontend roles”');
    expect(html).toContain('Needs your OK');
    expect(html).toContain('Confirm');
    expect(html).toContain('Not now');
    expect(html).toContain('data-memory-chip');
    expect(html).toContain('Remembered · Preference:');
    expect(html).toContain('Prefers remote roles');
    expect(html).toContain('Forget');
  });

  it('labels Autopilot results and marks a forgotten memory', () => {
    const html = render(
      createElement(AgentChat, {
        workspaceId: WS,
        initial: {
          ...withPayload({ actionIds: ['a1'], memoryIds: ['gone'] }),
          actions: [
            action({
              status: 'succeeded',
              authorization: 'autopilot',
              outcome: 'Campaign created.',
              link: '/app/campaigns/c1',
            }),
          ],
          memories: [],
        },
      }),
    );
    expect(html).toContain('Done on Autopilot');
    expect(html).toContain('recorded in the audit log');
    expect(html).toContain('href="/app/campaigns/c1"');
    expect(html).not.toContain('>Confirm<');
    expect(html).toContain('Forgotten');
  });

  it('shows proposals from a stopped turn at the end of the thread', () => {
    const html = render(
      createElement(AgentChat, {
        workspaceId: WS,
        initial: { ...detail(), actions: [action({ id: 'loose', summary: 'Loose proposal' })] },
      }),
    );
    expect(html).toContain('Loose proposal');
  });

  it('notes statements left out by grounding and a stopped reply', () => {
    const html = render(
      createElement(AgentChat, {
        workspaceId: WS,
        initial: withPayload({
          stopped: true,
          removedClaims: [{ text: 'You led a team of 12.', unsupported: ['12'] }],
        }),
      }),
    );
    expect(html).toContain('Stopped');
    expect(html).toContain('Left out 1 statement about you');
    expect(html).toContain('You led a team of 12.');
    expect(html).toContain('not in your information: 12');
  });

  it('shows the typing indicator when a reply is still running on the server', () => {
    const html = render(
      createElement(AgentChat, { workspaceId: WS, initial: { ...detail(), running: true } }),
    );
    expect(html).toContain('ZUILT is thinking…');
  });
});

describe('loading state', () => {
  it('has a labelled skeleton inside the chat frame', () => {
    const html = render(createElement(ChatSkeleton));
    expect(html).toContain('aria-label="Loading conversation"');
    expect(html).toContain('data-agent-chat');
  });
});
