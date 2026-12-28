import { describe, expect, it } from 'vitest';
import { isActiveNavItem, isSectionSlug, NAV_ITEMS, UPCOMING_SECTIONS } from './navigation';

describe('main navigation (spec §4.2)', () => {
  it('lists the spec sections in order', () => {
    expect(NAV_ITEMS.map((i) => i.label)).toEqual([
      'Overview',
      'Agent',
      'Campaigns',
      'CV Library',
      'Opportunities',
      'Applications',
      'Activity',
      'Integrations',
      'Billing',
      'Workspace Settings',
    ]);
  });

  it('marks only built sections as available, and every unbuilt one has a placeholder', () => {
    const unbuilt = NAV_ITEMS.filter((i) => !i.available);
    expect(unbuilt.map((i) => i.href)).toEqual(
      Object.keys(UPCOMING_SECTIONS).map((slug) => `/app/${slug}`),
    );
    for (const section of Object.values(UPCOMING_SECTIONS)) {
      expect(section.milestone).toMatch(/^M\d+$/);
      expect(section.summary.length).toBeGreaterThan(20);
    }
  });

  it('Applications is built (M9) and no longer a placeholder', () => {
    expect(NAV_ITEMS.find((i) => i.label === 'Applications')).toMatchObject({
      href: '/app/applications',
      available: true,
    });
    expect(isSectionSlug('applications')).toBe(false);
  });

  it('accepts known section slugs only', () => {
    expect(isSectionSlug('opportunities')).toBe(true);
    for (const bad of [
      'agent',
      'campaigns',
      'cv-library',
      'profile',
      'settings',
      'invite',
      'constructor',
      '__proto__',
      'toString',
      '',
    ]) {
      expect(isSectionSlug(bad)).toBe(false);
    }
  });

  it('highlights the current item', () => {
    const overview = NAV_ITEMS[0]!;
    const settings = NAV_ITEMS.at(-1)!;
    const campaigns = NAV_ITEMS[2]!;
    expect(isActiveNavItem(overview, '/app')).toBe(true);
    expect(isActiveNavItem(overview, '/app/settings')).toBe(false);
    expect(isActiveNavItem(settings, '/app/settings')).toBe(true);
    expect(isActiveNavItem(settings, '/app/invite')).toBe(true);
    expect(isActiveNavItem(campaigns, '/app/campaigns/123')).toBe(true);
    expect(isActiveNavItem(campaigns, '/app/campaignsx')).toBe(false);
    expect(campaigns).toMatchObject({ href: '/app/campaigns', available: true });
    expect(isActiveNavItem(campaigns, '/app/campaigns/new')).toBe(true);
    const agent = NAV_ITEMS[1]!;
    expect(agent).toMatchObject({ href: '/app/agent', available: true });
    expect(isActiveNavItem(agent, '/app/agent/123')).toBe(true);
    const cvLibrary = NAV_ITEMS[3]!;
    expect(cvLibrary).toMatchObject({ href: '/app/cv-library', available: true });
    expect(isActiveNavItem(cvLibrary, '/app/profile')).toBe(true);
    const activity = NAV_ITEMS.find((i) => i.label === 'Activity')!;
    expect(activity).toMatchObject({ href: '/app/activity', available: true });
    expect(isSectionSlug('activity')).toBe(false);
  });
});
