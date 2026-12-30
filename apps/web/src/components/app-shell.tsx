'use client';

import type { Route } from 'next';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useEffect, useState, type ReactNode } from 'react';
import {
  isActiveNavItem,
  isChatPath,
  NAV_ITEMS,
  NEW_CHAT_HREF,
  openConversationId,
} from '@/lib/navigation';
import { SignOutButton } from './auth-forms';
import { RecentChatList, useRecentChats } from './recent-chats';
import { Brand, Icon, cx, type IconName } from './ui';
import { ToastProvider } from './ui-client';
import { WorkspaceSwitcher, type SwitcherWorkspace } from './workspace-switcher';

const NAV_ICONS: Record<string, IconName> = {
  '/app/settings': 'settings',
  '/app/billing': 'card',
};

const linkClass =
  'flex items-center gap-2.5 rounded-lg px-3 py-2 text-sm font-medium outline-none focus-visible:ring-2 focus-visible:ring-brand/40';

/**
 * Signed-in shell: a slim left sidebar (New chat, Recent chats, Settings, Billing,
 * workspace and account) and the page. Chat pages fill the rest of the screen; other
 * pages sit in a padded column. Below `lg` the sidebar is a drawer opened from a top
 * bar that also has New chat. Access checks happen in the server layout.
 */
export function AppShell({
  workspaces,
  activeId,
  canOpenSettings,
  userEmail,
  children,
}: {
  workspaces: SwitcherWorkspace[];
  activeId: string;
  canOpenSettings: boolean;
  userEmail: string | null;
  children: ReactNode;
}) {
  const pathname = usePathname();
  const [drawerOpen, setDrawerOpen] = useState(false);
  const chat = isChatPath(pathname);
  const currentChat = openConversationId(pathname);
  const chats = useRecentChats(activeId, `${activeId}:${pathname}`);

  useEffect(() => {
    if (!drawerOpen) return;
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setDrawerOpen(false);
    document.addEventListener('keydown', onKey);
    const { overflow } = document.body.style;
    document.body.style.overflow = 'hidden';
    return () => {
      document.removeEventListener('keydown', onKey);
      document.body.style.overflow = overflow;
    };
  }, [drawerOpen]);

  const close = () => setDrawerOpen(false);

  const sidebar = (
    <div className="flex h-full flex-col gap-3 p-3">
      <div className="hidden px-2 pt-1 lg:block">
        <Brand href={NEW_CHAT_HREF} />
      </div>
      <Link
        href={NEW_CHAT_HREF}
        onClick={close}
        className={cx(
          linkClass,
          'border border-line bg-white text-ink shadow-card hover:bg-slate-50',
        )}
      >
        <Icon name="plus" className="h-4 w-4" />
        New chat
      </Link>
      <nav aria-label="Recent chats" className="-mx-1 min-h-0 flex-1 overflow-y-auto px-1">
        <p className="px-3 pb-1 pt-2 text-xs font-semibold text-subtle">Recent chats</p>
        <RecentChatList
          chats={chats}
          currentId={currentChat}
          workspaceId={activeId}
          onNavigate={close}
        />
      </nav>
      <nav aria-label="Main" className="border-t border-line pt-2">
        <ul className="flex flex-col gap-0.5">
          {NAV_ITEMS.map((item) => {
            const current = isActiveNavItem(item, pathname);
            return (
              <li key={item.href}>
                <Link
                  href={item.href}
                  onClick={close}
                  aria-current={current ? 'page' : undefined}
                  className={cx(
                    linkClass,
                    current ? 'bg-slate-100 text-ink' : 'text-slate-600 hover:bg-slate-50',
                  )}
                >
                  <Icon name={NAV_ICONS[item.href] ?? 'settings'} className="h-4 w-4" />
                  {item.label}
                </Link>
              </li>
            );
          })}
        </ul>
      </nav>
      <WorkspaceSwitcher
        workspaces={workspaces}
        activeId={activeId}
        canOpenSettings={canOpenSettings}
        onNavigate={close}
      />
      <div className="flex items-center gap-2 px-1">
        <span className="min-w-0 flex-1 truncate text-xs text-muted" title={userEmail ?? undefined}>
          {userEmail}
        </span>
        <SignOutButton />
      </div>
    </div>
  );

  return (
    <ToastProvider>
      <div className="flex min-h-dvh bg-white">
        <aside className="hidden w-64 shrink-0 border-r border-line bg-surface lg:sticky lg:top-0 lg:block lg:h-dvh">
          {sidebar}
        </aside>

        <div className="flex min-w-0 flex-1 flex-col">
          {/* Below lg: menu (recent chats, settings) beside New chat. */}
          <header className="sticky top-0 z-30 flex h-14 shrink-0 items-center gap-2 border-b border-line bg-white px-3 lg:hidden">
            <button
              type="button"
              onClick={() => setDrawerOpen(true)}
              aria-label="Open menu and recent chats"
              aria-expanded={drawerOpen}
              aria-controls="app-drawer"
              className="rounded-lg p-2 text-ink hover:bg-slate-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-brand/40"
            >
              <Icon name="menu" className="h-5 w-5" />
            </button>
            <Brand href={NEW_CHAT_HREF} />
            <Link
              href={NEW_CHAT_HREF}
              aria-label="New chat"
              className="ml-auto rounded-lg p-2 text-ink hover:bg-slate-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-brand/40"
            >
              <Icon name="plus" className="h-5 w-5" />
            </Link>
          </header>

          {drawerOpen ? (
            <div className="fixed inset-0 z-40 lg:hidden" id="app-drawer">
              <button
                type="button"
                aria-label="Close menu"
                onClick={close}
                className="absolute inset-0 bg-slate-900/40"
              />
              <div
                role="dialog"
                aria-modal="true"
                aria-label="Menu"
                className="absolute inset-y-0 left-0 w-[85vw] max-w-xs bg-surface shadow-xl"
              >
                {sidebar}
              </div>
            </div>
          ) : null}

          <main
            id="main"
            className={cx(
              'min-w-0 flex-1',
              chat
                ? 'flex h-[calc(100dvh-3.5rem)] flex-col lg:h-dvh'
                : 'mx-auto w-full max-w-3xl px-4 py-6 sm:px-6 sm:py-8 lg:py-10',
            )}
          >
            {children}
          </main>
        </div>
      </div>
    </ToastProvider>
  );
}

/** Settings sub-navigation, shared by the settings pages. */
export function SettingsTabs({ current }: { current: 'workspace' | 'integrations' }) {
  const items: { key: typeof current; label: string; href: Route }[] = [
    { key: 'workspace', label: 'Workspace', href: '/app/settings' as Route },
    { key: 'integrations', label: 'Integrations', href: '/app/settings/integrations' as Route },
  ];
  return (
    <nav aria-label="Settings sections" className="flex gap-1 border-b border-line">
      {items.map((i) => (
        <Link
          key={i.key}
          href={i.href}
          aria-current={i.key === current ? 'page' : undefined}
          className={cx(
            '-mb-px border-b-2 px-3 py-2 text-sm font-medium outline-none focus-visible:ring-2 focus-visible:ring-brand/40',
            i.key === current
              ? 'border-ink text-ink'
              : 'border-transparent text-muted hover:text-ink',
          )}
        >
          {i.label}
        </Link>
      ))}
    </nav>
  );
}
