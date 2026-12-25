import type { Route } from 'next';

/**
 * Main application navigation (spec §4.2), in the spec's order. Sections whose
 * milestone has not shipped render an honest "coming in a later milestone" page
 * (app/app/[section]/page.tsx) and never show sample data.
 */

export type SectionSlug =
  | 'agent'
  | 'campaigns'
  | 'opportunities'
  | 'applications'
  | 'activity'
  | 'integrations'
  | 'billing';

export interface NavItem {
  label: string;
  href: Route;
  /** True when the section is built; false renders the placeholder page. */
  available: boolean;
}

export interface UpcomingSection {
  slug: SectionSlug;
  label: string;
  milestone: string;
  summary: string;
}

export const UPCOMING_SECTIONS: Record<SectionSlug, UpcomingSection> = {
  agent: {
    slug: 'agent',
    label: 'Agent',
    milestone: 'M6',
    summary:
      'The central ZUILT assistant: one conversation where you describe your goals and it asks only for the context it still needs.',
  },
  campaigns: {
    slug: 'campaigns',
    label: 'Campaigns',
    milestone: 'M5',
    summary:
      'Goal-driven campaigns (a job search, freelance hunt or scholarship drive) with their own context, targets and progress.',
  },
  opportunities: {
    slug: 'opportunities',
    label: 'Opportunities',
    milestone: 'M8',
    summary:
      'Jobs, gigs and programmes discovered for your campaigns, de-duplicated and ranked against your profile.',
  },
  applications: {
    slug: 'applications',
    label: 'Applications',
    milestone: 'M9',
    summary:
      'Tailored application drafts and the approvals you give before anything is sent on your behalf.',
  },
  activity: {
    slug: 'activity',
    label: 'Activity',
    milestone: 'M7',
    summary:
      'What the assistant and its specialist agents did, step by step, so every action is traceable.',
  },
  integrations: {
    slug: 'integrations',
    label: 'Integrations',
    milestone: 'M10',
    summary:
      'Connect email and other accounts with clear, revocable permissions so ZUILT can act for you.',
  },
  billing: {
    slug: 'billing',
    label: 'Billing',
    milestone: 'M11',
    summary: 'Credits, plans and payments for the work ZUILT runs on your behalf.',
  },
};

export function isSectionSlug(value: string): value is SectionSlug {
  return Object.prototype.hasOwnProperty.call(UPCOMING_SECTIONS, value);
}

const section = (slug: SectionSlug): NavItem => ({
  label: UPCOMING_SECTIONS[slug].label,
  href: `/app/${slug}` as Route,
  available: false,
});

export const NAV_ITEMS: readonly NavItem[] = [
  { label: 'Overview', href: '/app', available: true },
  section('agent'),
  section('campaigns'),
  // M4: CV Library (with the Professional Profile at /app/profile).
  { label: 'CV Library', href: '/app/cv-library' as Route, available: true },
  section('opportunities'),
  section('applications'),
  section('activity'),
  section('integrations'),
  section('billing'),
  { label: 'Workspace Settings', href: '/app/settings' as Route, available: true },
];

/** Whether `pathname` belongs to the nav item (Overview matches only /app itself). */
export function isActiveNavItem(item: NavItem, pathname: string): boolean {
  if (item.href === '/app') return pathname === '/app';
  // Inviting people is part of workspace settings.
  if (item.href === '/app/settings' && pathname === '/app/invite') return true;
  // The professional profile lives with the CV library.
  if (item.href === '/app/cv-library' && pathname === '/app/profile') return true;
  return pathname === item.href || pathname.startsWith(`${item.href}/`);
}
