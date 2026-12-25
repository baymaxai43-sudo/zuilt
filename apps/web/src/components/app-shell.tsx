'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useEffect, useState, type ReactNode } from 'react';
import { isActiveNavItem, NAV_ITEMS } from '@/lib/navigation';
import { SignOutButton } from './auth-forms';
import { WorkspaceSwitcher, type SwitcherWorkspace } from './workspace-switcher';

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

  const nav = (
    <div className="flex h-full flex-col gap-6 p-4">
      <Link
        href="/app"
        onClick={close}
        className="hidden px-1 text-sm font-semibold uppercase tracking-widest text-brand lg:block"
      >
        ZUILT
      </Link>
      <WorkspaceSwitcher
        workspaces={workspaces}
        activeId={activeId}
        canOpenSettings={canOpenSettings}
        onNavigate={close}
      />
      <nav aria-label="Main" className="flex-1 overflow-y-auto">
        <ul className="flex flex-col gap-0.5">
          {NAV_ITEMS.map((item) => {
            const current = isActiveNavItem(item, pathname);
            return (
              <li key={item.href}>
                <Link
                  href={item.href}
                  onClick={close}
                  aria-current={current ? 'page' : undefined}
                  className={`flex items-center justify-between rounded-lg px-3 py-2 text-sm transition focus:outline-none focus-visible:ring-2 focus-visible:ring-brand/40 ${
                    current
                      ? 'bg-brand/10 font-semibold text-brand'
                      : 'text-slate-700 hover:bg-slate-100 hover:text-ink'
                  }`}
                >
                  <span>{item.label}</span>
                  {!item.available ? (
                    <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[10px] font-medium uppercase tracking-wide text-muted">
                      Soon
                    </span>
                  ) : null}
                </Link>
              </li>
            );
          })}
        </ul>
      </nav>
      <div className="flex items-center justify-between gap-2 border-t border-slate-200 pt-4">
        <span className="min-w-0 truncate text-xs text-muted" title={userEmail ?? undefined}>
          {userEmail}
        </span>
        <SignOutButton />
      </div>
    </div>
  );

  return (
    <div className="min-h-dvh bg-slate-50 lg:flex">
      {/* Desktop / laptop sidebar */}
      <aside className="hidden w-72 shrink-0 border-r border-slate-200 bg-white lg:sticky lg:top-0 lg:block lg:h-dvh">
        {nav}
      </aside>

      {/* Tablet / mobile top bar */}
      <header className="sticky top-0 z-30 flex items-center gap-3 border-b border-slate-200 bg-white px-4 py-3 lg:hidden">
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
        <Link href="/app" className="text-sm font-semibold uppercase tracking-widest text-brand">
          ZUILT
        </Link>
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
            className="absolute inset-0 bg-slate-900/40"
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

      <main className="mx-auto w-full max-w-5xl flex-1 px-4 py-6 sm:px-6 sm:py-8 lg:px-10">
        {children}
      </main>
    </div>
  );
}
