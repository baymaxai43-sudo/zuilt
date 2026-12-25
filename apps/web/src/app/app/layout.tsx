import type { ReactNode } from 'react';
import Link from 'next/link';
import { SignOutButton } from '@/components/auth-forms';
import { requireAppViewer } from '@/lib/server/viewer';

export const dynamic = 'force-dynamic';

/**
 * Signed-in application shell. The layout enforces the onboarding gate server-side:
 * no session -> /login, no workspace -> /onboarding/workspace, onboarding open ->
 * /onboarding/cv. The workspace switcher and navigation arrive in M3.
 */
export default async function AppLayout({ children }: { children: ReactNode }) {
  const viewer = await requireAppViewer('/app');
  return (
    <div className="flex min-h-dvh flex-col">
      <header className="border-b border-slate-200 bg-white">
        <div className="mx-auto flex w-full max-w-5xl items-center justify-between gap-4 px-4 py-3 sm:px-6">
          <div className="flex min-w-0 items-center gap-3">
            <Link
              href="/app"
              className="text-sm font-semibold uppercase tracking-widest text-brand"
            >
              ZUILT
            </Link>
            <span aria-hidden className="text-slate-300">
              /
            </span>
            <span className="truncate text-sm font-medium" title={viewer.active.name}>
              {viewer.active.name}
            </span>
          </div>
          <div className="flex items-center gap-2">
            <span className="hidden truncate text-sm text-muted sm:inline">
              {viewer.user.email}
            </span>
            <SignOutButton />
          </div>
        </div>
      </header>
      <main className="mx-auto w-full max-w-5xl flex-1 px-4 py-8 sm:px-6">{children}</main>
    </div>
  );
}
