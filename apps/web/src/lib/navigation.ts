import type { Route } from 'next';

/**
 * The app is one chat. The sidebar holds New chat, the member's recent chats, then
 * these two links. CV Library, Campaigns, Opportunities, Applications and Activity were
 * removed as pages (2026-12-29): their work happens in the chat, and their old URLs
 * redirect to /app/agent (next.config.ts). The data and services behind them remain.
 */

export interface NavItem {
  label: string;
  href: Route;
}

export const NEW_CHAT_HREF = '/app/agent' as Route;

export const NAV_ITEMS: readonly NavItem[] = [
  { label: 'Settings', href: '/app/settings' as Route },
  { label: 'Billing', href: '/app/billing' as Route },
];

/** Old page URLs and where they go now (used by next.config.ts redirects). */
export const REMOVED_PAGES: readonly { source: string; destination: string }[] = [
  { source: '/app/cv-library', destination: '/app/agent' },
  { source: '/app/profile', destination: '/app/agent' },
  { source: '/app/activity', destination: '/app/agent' },
  { source: '/app/opportunities', destination: '/app/agent' },
  { source: '/app/applications', destination: '/app/agent' },
  { source: '/app/applications/:path*', destination: '/app/agent' },
  { source: '/app/campaigns', destination: '/app/agent' },
  { source: '/app/campaigns/:path*', destination: '/app/agent' },
  { source: '/app/integrations', destination: '/app/settings/integrations' },
];

/** Whether `pathname` belongs to the nav item. Inviting people is part of settings. */
export function isActiveNavItem(item: NavItem, pathname: string): boolean {
  if (item.href === '/app/settings' && pathname === '/app/invite') return true;
  return pathname === item.href || pathname.startsWith(`${item.href}/`);
}

/** Chat pages fill the screen; every other page sits in a padded column. */
export function isChatPath(pathname: string): boolean {
  return pathname === '/app/agent' || pathname.startsWith('/app/agent/');
}

/** The conversation open at `pathname`, if any. */
export function openConversationId(pathname: string): string | null {
  const m = /^\/app\/agent\/([0-9a-f-]{36})$/i.exec(pathname);
  return m ? m[1]!.toLowerCase() : null;
}
