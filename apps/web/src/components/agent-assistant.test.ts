import { describe, expect, it, vi } from 'vitest';
import type { ActionView, MemoryView } from '@zuilt/agent';

vi.mock('@/lib/client/api', () => ({ api: vi.fn() }));

const { actionStatus, applyStreamEvent, emptyLive } = await import('./agent-assistant');

const action = (overrides: Partial<ActionView> = {}): ActionView => ({
  id: 'a1',
  conversationId: 'c',
  tool: 'create_campaign',
  label: 'Create a campaign',
  summary: 'Create campaign',
  details: [],
  status: 'proposed',
  authorization: null,
  automationMode: null,
  campaignId: null,
  applicationId: null,
  outcome: null,
  link: null,
  errorReason: null,
  createdAt: 'now',
  expiresAt: 'later',
  ...overrides,
});

const memory: MemoryView = {
  id: 'm1',
  kind: 'fact',
  body: 'Lives in Lagos',
  evidence: null,
  source: 'chat',
  conversationId: 'c',
  createdAt: 'now',
};

describe('applyStreamEvent (live reply)', () => {
  it('starts empty and appends text deltas', () => {
    let live = emptyLive('Hi');
    expect(live).toEqual({
      userText: 'Hi',
      text: '',
      tools: [],
      actions: [],
      memories: [],
      done: false,
    });
    live = applyStreamEvent(live, { event: 'delta', data: { text: 'Hello' } });
    live = applyStreamEvent(live, { event: 'delta', data: { text: ', there' } });
    live = applyStreamEvent(live, { event: 'delta', data: {} });
    expect(live.text).toBe('Hello, there');
  });

  it('replaces a running tool with its result and keeps separate calls apart', () => {
    let live = emptyLive('x');
    live = applyStreamEvent(live, {
      event: 'tool',
      data: { name: 'get_profile', label: 'Reading your profile', status: 'running' },
    });
    live = applyStreamEvent(live, {
      event: 'tool',
      data: { name: 'list_campaigns', label: 'Checking campaigns', status: 'running' },
    });
    live = applyStreamEvent(live, {
      event: 'tool',
      data: { name: 'get_profile', label: 'Reading your profile', status: 'done' },
    });
    live = applyStreamEvent(live, {
      event: 'tool',
      data: { name: 'list_campaigns', label: 'Checking campaigns', status: 'failed' },
    });
    expect(live.tools).toEqual([
      { name: 'get_profile', label: 'Reading your profile', status: 'done' },
      { name: 'list_campaigns', label: 'Checking campaigns', status: 'failed' },
    ]);
    // The same tool called again later is a new entry.
    live = applyStreamEvent(live, {
      event: 'tool',
      data: { name: 'get_profile', label: 'Reading your profile', status: 'running' },
    });
    expect(live.tools).toHaveLength(3);
  });

  it('keeps one card per action (newest view wins) and collects memories', () => {
    let live = emptyLive('x');
    live = applyStreamEvent(live, { event: 'action', data: { action: action() } });
    live = applyStreamEvent(live, {
      event: 'action',
      data: { action: action({ status: 'succeeded', authorization: 'autopilot' }) },
    });
    live = applyStreamEvent(live, { event: 'action', data: { action: action({ id: 'a2' }) } });
    expect(live.actions.map((a) => [a.id, a.status])).toEqual([
      ['a1', 'succeeded'],
      ['a2', 'proposed'],
    ]);
    live = applyStreamEvent(live, { event: 'memory', data: { memory } });
    expect(live.memories).toEqual([memory]);
  });

  it('done replaces the text with the reviewed reply; unknown events change nothing', () => {
    let live = applyStreamEvent(emptyLive('x'), {
      event: 'delta',
      data: { text: 'You led a team of 12. Hi' },
    });
    const same = applyStreamEvent(live, { event: 'start', data: {} });
    expect(same).toBe(live);
    live = applyStreamEvent(live, { event: 'done', data: { content: 'Hi' } });
    expect(live).toMatchObject({ text: 'Hi', done: true });
    // A done without content keeps what was streamed.
    const kept = applyStreamEvent(
      applyStreamEvent(emptyLive('x'), { event: 'delta', data: { text: 'abc' } }),
      { event: 'done', data: {} },
    );
    expect(kept).toMatchObject({ text: 'abc', done: true });
  });
});

describe('actionStatus', () => {
  it('labels every status', () => {
    expect(actionStatus(action()).label).toBe('Needs your OK');
    expect(actionStatus(action({ status: 'confirmed' })).label).toBe('Running');
    expect(
      actionStatus(action({ status: 'succeeded', authorization: 'user_confirmed' })).label,
    ).toBe('Done');
    expect(actionStatus(action({ status: 'succeeded', authorization: 'autopilot' })).label).toBe(
      'Done on Autopilot',
    );
    expect(actionStatus(action({ status: 'failed' })).tone).toBe('danger');
    expect(actionStatus(action({ status: 'cancelled' })).label).toBe('Cancelled');
    expect(actionStatus(action({ status: 'expired' })).label).toBe('Expired');
  });
});
