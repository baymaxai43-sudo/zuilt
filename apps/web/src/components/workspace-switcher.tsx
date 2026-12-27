'use client';

import type { Route } from 'next';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useId, useRef, useState } from 'react';
import { api } from '@/lib/client/api';

/**
 * Workspace switcher (spec §4.1): a dropdown at the top of the app navigation that
 * shows the current workspace, lists the user's workspaces, switches without a
 * sign-out, and offers "Create workspace" and (owners/admins) "Workspace settings".
 *
 * Switching calls POST /api/workspaces/active, which checks membership server-side
 * before setting the active-workspace cookie; the server components then re-render
 * for the new workspace (router.refresh). The list itself comes from memberships
 * loaded under RLS, so it can only contain the user's own workspaces.
 */

export interface SwitcherWorkspace {
  workspaceId: string;
  name: string;
  role: 'owner' | 'admin' | 'member';
}

export function WorkspaceSwitcher({
  workspaces,
  activeId,
  canOpenSettings,
  onNavigate,
}: {
  workspaces: SwitcherWorkspace[];
  activeId: string;
  canOpenSettings: boolean;
  /** Called after a navigation from the menu (closes the mobile drawer). */
  onNavigate?: () => void;
}) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [pendingId, setPendingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const panelId = useId();
  const active = workspaces.find((w) => w.workspaceId === activeId) ?? workspaces[0];

  useEffect(() => {
    if (!open) return;
    const onPointer = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setOpen(false);
        buttonRef.current?.focus();
      }
    };
    document.addEventListener('pointerdown', onPointer);
    document.addEventListener('keydown', onKey);
    panelRef.current?.querySelector<HTMLElement>('button, a')?.focus();
    return () => {
      document.removeEventListener('pointerdown', onPointer);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  async function switchTo(workspaceId: string) {
    if (workspaceId === activeId) {
      setOpen(false);
      return;
    }
    setPendingId(workspaceId);
    setError(null);
    const res = await api('/api/workspaces/active', { body: { workspaceId } });
    setPendingId(null);
    if (!res.ok) {
      setError(
        res.error.code === 'NOT_FOUND'
          ? 'You no longer have access to that workspace.'
          : res.error.message,
      );
      router.refresh();
      return;
    }
    setOpen(false);
    onNavigate?.();
    // Stay on the current page; server components re-render for the new workspace.
    router.refresh();
  }

  if (!active) return null;

  return (
    <div ref={rootRef} className="relative">
      <button
        ref={buttonRef}
        type="button"
        aria-haspopup="true"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center gap-3 rounded-xl border border-line bg-white px-3 py-2.5 text-left shadow-card transition hover:border-line-strong focus:outline-none focus-visible:ring-2 focus-visible:ring-brand/40"
      >
        <WorkspaceMark name={active.name} />
        <span className="min-w-0 flex-1">
          <span className="block text-xs font-medium uppercase tracking-wide text-muted">
            Workspace
          </span>
          <span className="block truncate text-sm font-semibold text-ink" title={active.name}>
            {active.name}
          </span>
        </span>
        <svg
          aria-hidden
          viewBox="0 0 20 20"
          className={`h-4 w-4 shrink-0 text-muted transition ${open ? 'rotate-180' : ''}`}
        >
          <path
            fill="currentColor"
            d="M5.3 7.3a1 1 0 0 1 1.4 0L10 10.6l3.3-3.3a1 1 0 1 1 1.4 1.4l-4 4a1 1 0 0 1-1.4 0l-4-4a1 1 0 0 1 0-1.4Z"
          />
        </svg>
      </button>

      {open ? (
        <div
          ref={panelRef}
          id={panelId}
          className="absolute left-0 right-0 z-40 mt-2 overflow-hidden rounded-xl border border-line bg-white shadow-raised"
        >
          <p className="px-3 pb-1 pt-3 text-xs font-medium uppercase tracking-wide text-muted">
            Your workspaces
          </p>
          <ul className="max-h-72 overflow-y-auto py-1">
            {workspaces.map((w) => {
              const isActive = w.workspaceId === active.workspaceId;
              return (
                <li key={w.workspaceId}>
                  <button
                    type="button"
                    aria-current={isActive ? 'true' : undefined}
                    disabled={pendingId !== null}
                    onClick={() => switchTo(w.workspaceId)}
                    className="flex w-full items-center gap-3 px-3 py-2 text-left text-sm hover:bg-slate-50 focus:bg-slate-50 focus:outline-none disabled:opacity-60"
                  >
                    <WorkspaceMark name={w.name} small />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate font-medium text-ink">{w.name}</span>
                      <span className="block text-xs capitalize text-muted">{w.role}</span>
                    </span>
                    {pendingId === w.workspaceId ? (
                      <span className="text-xs text-muted">Switching…</span>
                    ) : isActive ? (
                      <svg
                        aria-label="Current workspace"
                        viewBox="0 0 20 20"
                        className="h-4 w-4 text-brand"
                      >
                        <path
                          fill="currentColor"
                          d="M16.7 5.3a1 1 0 0 1 0 1.4l-8 8a1 1 0 0 1-1.4 0l-4-4a1 1 0 1 1 1.4-1.4L8 12.6l7.3-7.3a1 1 0 0 1 1.4 0Z"
                        />
                      </svg>
                    ) : null}
                  </button>
                </li>
              );
            })}
          </ul>
          {error ? (
            <p role="alert" className="px-3 pb-2 text-xs text-red-600">
              {error}
            </p>
          ) : null}
          <div className="border-t border-line py-1">
            <Link
              href={'/app/workspaces/new' as Route}
              onClick={() => {
                setOpen(false);
                onNavigate?.();
              }}
              className="block px-3 py-2 text-sm font-medium text-ink hover:bg-slate-50 focus:bg-slate-50 focus:outline-none"
            >
              + Create workspace
            </Link>
            {canOpenSettings ? (
              <Link
                href={'/app/settings' as Route}
                onClick={() => {
                  setOpen(false);
                  onNavigate?.();
                }}
                className="block px-3 py-2 text-sm font-medium text-ink hover:bg-slate-50 focus:bg-slate-50 focus:outline-none"
              >
                Workspace settings
              </Link>
            ) : null}
          </div>
        </div>
      ) : null}
    </div>
  );
}

function WorkspaceMark({ name, small = false }: { name: string; small?: boolean }) {
  const initial = name.trim().charAt(0).toUpperCase() || 'W';
  return (
    <span
      aria-hidden
      className={`flex shrink-0 items-center justify-center rounded-lg bg-gradient-to-br from-brand-500 to-violet-600 font-semibold text-white ${
        small ? 'h-7 w-7 text-xs' : 'h-9 w-9 text-sm'
      }`}
    >
      {initial}
    </span>
  );
}
