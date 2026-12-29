import { describe, expect, it } from 'vitest';
import type { ActionView } from '@zuilt/agent';
import { actionLine, applyStreamEvent, emptyLive } from './agent-assistant';

const action = (over: Partial<ActionView> = {}): ActionView => ({
  id: 'a1',
  conversationId: 'c',
  tool: 'create_campaign',
  label: 'Create a campaign',
  summary: 'Create the campaign “Data roles”',
  details: [],
  status: 'proposed',
  authorization: null,
  automationMode: null,
  campaignId: null,
  applicationId: null,
  outcome: null,
  link: null,
  errorReason: null,
  createdAt: '2026-12-29T10:00:00.000Z',
  expiresAt: '2026-12-30T10:00:00.000Z',
  ...over,
});

describe('live reply', () => {
  it('starts with a status line and keeps only the latest status', () => {
    let live = emptyLive('hi');
    expect(live.status).toBe('Sending…');
    live = applyStreamEvent(live, { event: 'start', data: {} });
    live = applyStreamEvent(live, { event: 'status', data: { text: 'Reading your profile…' } });
    live = applyStreamEvent(live, { event: 'status', data: { text: 'Thinking…' } });
    expect(live).toMatchObject({ started: true, status: 'Thinking…' });
  });

  it('appends text, replaces an action by id, and ends on done', () => {
    let live = emptyLive('hi');
    live = applyStreamEvent(live, { event: 'delta', data: { text: 'Hel' } });
    live = applyStreamEvent(live, { event: 'delta', data: { text: 'lo' } });
    live = applyStreamEvent(live, { event: 'action', data: { action: action() } });
    live = applyStreamEvent(live, {
      event: 'action',
      data: { action: action({ status: 'succeeded' }) },
    });
    expect(live.text).toBe('Hello');
    expect(live.actions).toHaveLength(1);
    expect(live.actions[0]!.status).toBe('succeeded');
    live = applyStreamEvent(live, { event: 'done', data: { content: 'Hello.' } });
    expect(live).toMatchObject({ text: 'Hello.', done: true, status: null });
  });

  it('ignores events it does not know (tool, memory)', () => {
    const live = emptyLive('hi');
    expect(applyStreamEvent(live, { event: 'tool', data: { name: 'x' } })).toBe(live);
    expect(applyStreamEvent(live, { event: 'memory', data: {} })).toBe(live);
  });
});

describe('action lines', () => {
  it('says what happened in one line', () => {
    expect(actionLine(action({ status: 'succeeded', outcome: 'Created it.' }))).toBe('Created it.');
    expect(actionLine(action({ status: 'cancelled' }))).toMatch(/^Skipped/);
    expect(actionLine(action({ status: 'expired' }))).toMatch(/^Expired/);
    expect(actionLine(action({ status: 'failed' }))).toMatch(/^Didn’t go through/);
  });
});
