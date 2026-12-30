import { describe, expect, it } from 'vitest';
import { CHAT_STATE_COPY, chatState, visibleChats } from './recent-chats';

describe('recent chats (campaign = chat)', () => {
  const campaign = (status: string) => ({ id: 'c', name: 'Search', status });

  it('shows running while a reply is written or the chat’s search is active, paused when paused', () => {
    expect(chatState({ running: true, campaign: null })).toBe('running');
    expect(chatState({ running: false, campaign: campaign('active') })).toBe('running');
    expect(chatState({ running: false, campaign: campaign('paused') })).toBe('paused');
    expect(chatState({ running: false, campaign: campaign('archived') })).toBeNull();
    expect(chatState({ running: false, campaign: null })).toBeNull();
    expect(CHAT_STATE_COPY.paused).toBe('Paused');
  });

  it('lists started chats only, newest first as given', () => {
    const chats = [
      { id: '1', title: 'A', messageCount: 0 },
      { id: '2', title: 'B', messageCount: 3 },
      { id: '3', title: null, messageCount: 0, running: true },
    ];
    expect(visibleChats(chats).map((c) => c.id)).toEqual(['2', '3']);
  });
});
