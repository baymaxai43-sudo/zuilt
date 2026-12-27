'use client';

import type { Route } from 'next';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useEffect, useState, type ReactNode } from 'react';
import { isActiveNavItem, NAV_ITEMS } from '@/lib/navigation';
import { SignOutButton } from './auth-forms';
import { Brand, Icon, cx, type IconName } from './ui';
import { ToastProvider } from './ui-client';
import { WorkspaceSwitcher, type SwitcherWorkspace } from './workspace-switcher';

const NAV_ICONS: Record<string, IconName> = {
  '/app': 'home',
  '/app/agent': 'agent',
  '/app/campaigns': 'campaign',
  '/app/cv-library': 'cv',
  '/app/opportunities': 'search',
  '/app/applications': 'send',
  '/app/activity': 'activity',
  '/app/integrations': 'plug',
  '/app/billing': 'card',
  '/app/settings': 'settings',
};

/**
 * Signed-in application shell: workspace switcher at the top of the navigation,
 * then the main navigation (spec §4.2). Desktop/laptop: fixed sidebar. Tablet and
 * mobile: a top bar with the current workspace and a menu button that opens the
 * same navigation as a drawer. Access checks happen in the server layout; this
 * component only renders what it is given.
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
  const activeName = workspaces.find((w) => w.workspaceId === activeId)?.name ?? '';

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

  const initial = (userEmail ?? '?').trim().charAt(0).toUpperCase();

  const nav = (
    <div className="flex h-full flex-col gap-5 p-4">
      <div className="hidden px-1 pt-1 lg:block">
        <Brand href={'/app' as Route} />
      </div>
      <WorkspaceSwitcher
        workspaces={workspaces}
        activeId={activeId}
        canOpenSettings={canOpenSettings}
        onNavigate={close}
      />
      <nav aria-label="Main" className="-mx-1 flex-1 overflow-y-auto px-1">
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
                    'group relative flex items-center gap-3 rounded-lg px-3 py-2 text-sm font-medium transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-brand/40',
                    current
                      ? 'bg-brand-50 text-brand-800'
                      : 'text-slate-600 hover:bg-slate-100/80 hover:text-ink',
                    !item.available && !current && 'text-slate-500',
                  )}
                >
                  {current ? (
                    <span
                      aria-hidden
                      className="absolute inset-y-1.5 -left-1 w-1 rounded-full bg-brand"
                    />
                  ) : null}
                  <Icon
                    name={NAV_ICONS[item.href] ?? 'sparkle'}
                    className={cx(
                      'h-[18px] w-[18px] shrink-0',
                      current ? 'text-brand' : 'text-slate-400 group-hover:text-slate-600',
                    )}
                  />
                  <span className="flex-1">{item.label}</span>
                  {!item.available ? (
                    <span className="rounded-full bg-slate-100 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-slate-500">
                      Soon
                    </span>
                  ) : null}
                </Link>
              </li>
            );
          })}
        </ul>
      </nav>
      <div className="flex items-center gap-2.5 rounded-xl border border-line bg-surface/80 p-2.5">
        <span
          aria-hidden
          className="grid h-8 w-8 shrink-0 place-items-center rounded-full bg-gradient-to-br from-slate-700 to-slate-900 text-xs font-semibold text-white"
        >
          {initial}
        </span>
        <span
          className="min-w-0 flex-1 truncate text-xs font-medium text-muted"
          title={userEmail ?? undefined}
        >
          {userEmail}
        </span>
        <SignOutButton />
      </div>
    </div>
  );

  return (
    <ToastProvider>
      <div className="min-h-dvh bg-surface lg:flex">
        {/* Desktop / laptop sidebar */}
        <aside className="hidden w-72 shrink-0 border-r border-line bg-white lg:sticky lg:top-0 lg:block lg:h-dvh">
          {nav}
        </aside>

        {/* Tablet / mobile top bar */}
        <header className="sticky top-0 z-30 flex items-center gap-3 border-b border-line bg-white/85 px-4 py-3 backdrop-blur-xl lg:hidden">
          <button
            type="button"
            onClick={() => setDrawerOpen(true)}
            aria-label="Open navigation"
            aria-expanded={drawerOpen}
            aria-controls="app-drawer"
            className="rounded-lg p-2 text-ink hover:bg-slate-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-brand/40"
          >
            <svg aria-hidden viewBox="0 0 20 20" className="h-5 w-5">
              <path
                fill="currentColor"
                d="M3 5a1 1 0 0 1 1-1h12a1 1 0 1 1 0 2H4a1 1 0 0 1-1-1Zm0 5a1 1 0 0 1 1-1h12a1 1 0 1 1 0 2H4a1 1 0 0 1-1-1Zm1 4a1 1 0 1 0 0 2h12a1 1 0 1 0 0-2H4Z"
              />
            </svg>
          </button>
          <Brand href={'/app' as Route} />
          <span aria-hidden className="text-slate-300">
            /
          </span>
          <span className="min-w-0 truncate text-sm font-medium" title={activeName}>
            {activeName}
          </span>
        </header>

        {drawerOpen ? (
          <div className="fixed inset-0 z-40 lg:hidden" id="app-drawer">
            <button
              type="button"
              aria-label="Close navigation"
              onClick={close}
              className="absolute inset-0 bg-slate-900/40 backdrop-blur-sm"
            />
            <div
              role="dialog"
              aria-modal="true"
              aria-label="Navigation"
              className="absolute inset-y-0 left-0 w-[85vw] max-w-xs overflow-y-auto bg-white shadow-xl"
            >
              {nav}
            </div>
          </div>
        ) : null}

        <main
          id="main"
          className="mx-auto w-full max-w-6xl flex-1 px-4 py-6 sm:px-6 sm:py-8 lg:px-10 lg:py-10"
        >
          {children}
        </main>
      </div>
    </ToastProvider>
  );
}
