import { describe, expect, it } from 'vitest';
import nextConfig from '../../next.config';
import {
  isActiveNavItem,
  isChatPath,
  NAV_ITEMS,
  openConversationId,
  REMOVED_PAGES,
} from './navigation';

describe('navigation (one-flow chat)', () => {
  it('keeps only Settings and Billing besides the chat', () => {
    expect(NAV_ITEMS.map((i) => i.label)).toEqual(['Settings', 'Billing']);
  });

  it('redirects every removed page to the chat (integrations to settings)', async () => {
    const redirects = await nextConfig.redirects!();
    for (const page of REMOVED_PAGES) {
      expect(redirects).toContainEqual({ ...page, permanent: false });
    }
    const sources = redirects.map((r) => r.source);
    for (const old of ['/app/cv-library', '/app/activity', '/app/opportunities']) {
      expect(sources).toContain(old);
    }
    expect(sources).toContain('/app/campaigns/:path*');
    expect(sources).toContain('/app/applications/:path*');
  });

  it('marks the current section; invites belong to settings', () => {
    const settings = NAV_ITEMS[0]!;
    expect(isActiveNavItem(settings, '/app/settings')).toBe(true);
    expect(isActiveNavItem(settings, '/app/settings/integrations')).toBe(true);
    expect(isActiveNavItem(settings, '/app/invite')).toBe(true);
    expect(isActiveNavItem(settings, '/app/agent')).toBe(false);
  });

  it('knows chat pages and the open conversation', () => {
    const id = '11111111-1111-4111-8111-111111111111';
    expect(isChatPath('/app/agent')).toBe(true);
    expect(isChatPath(`/app/agent/${id}`)).toBe(true);
    expect(isChatPath('/app/settings')).toBe(false);
    expect(openConversationId(`/app/agent/${id}`)).toBe(id);
    expect(openConversationId('/app/agent')).toBeNull();
  });
});
