import type { ReactNode } from 'react';
import { permissionsFor } from '@zuilt/workspaces';
import { AppShell } from '@/components/app-shell';
import { requireAppViewer } from '@/lib/server/viewer';

export const dynamic = 'force-dynamic';

/**
 * Signed-in application shell. The layout enforces the onboarding gate server-side:
 * no session -> /login, no workspace -> /onboarding/workspace, onboarding open ->
 * /onboarding/cv. The workspace list and the active workspace come from memberships
 * loaded under RLS; the active-workspace cookie is honoured only for a current
 * membership (lib/server/session.ts).
 */
export default async function AppLayout({ children }: { children: ReactNode }) {
  const viewer = await requireAppViewer('/app');
  const workspaces = viewer.account.memberships.map((m) => ({
    workspaceId: m.workspaceId,
    name: m.name,
    role: m.role,
  }));
  return (
    <AppShell
      workspaces={workspaces}
      activeId={viewer.active.workspaceId}
      canOpenSettings={permissionsFor(viewer.active.role).canEditSettings}
      userEmail={viewer.user.email}
    >
      {children}
    </AppShell>
  );
}
