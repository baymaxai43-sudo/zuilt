import type { Metadata, Route } from 'next';
import Link from 'next/link';
import type { Membership, WorkspaceMember } from '@zuilt/workspaces';
import {
  assignableRoles,
  leaveRefusal,
  permissionsFor,
  removalRefusal,
} from '@zuilt/workspaces/permissions';
import {
  DeleteWorkspaceForm,
  LeaveWorkspaceButton,
  MemberActions,
  RenameWorkspaceForm,
  TransferOwnershipForm,
} from '@/components/settings-forms';
import type { MemoryView, OutreachSettings } from '@zuilt/agent';
import { SettingsTabs } from '@/components/app-shell';
import { AssistantMemorySettings } from '@/components/assistant-memory';
import { OutreachSettingsForm } from '@/components/outreach-settings';
import { Alert, Card, PageHeader } from '@/components/ui';
import { backendData } from '@/lib/server/backend';
import { requireAppViewer } from '@/lib/server/viewer';

export const metadata: Metadata = { title: 'Workspace settings' };
export const dynamic = 'force-dynamic';

const dateFormat = new Intl.DateTimeFormat('en', { dateStyle: 'medium' });

/**
 * Workspace settings for the active workspace. Every member can see the member list
 * and leave; owners/admins rename and manage members; owners transfer ownership and
 * delete. Data is loaded under RLS for the signed-in user; actions are re-checked by
 * the API and the database.
 */
export default async function WorkspaceSettingsPage() {
  const viewer = await requireAppViewer('/app/settings');
  const { active } = viewer;
  const ws = `/api/workspaces/${active.workspaceId}`;
  const [{ workspace, details: dates }, { members }, memories, outreach] = await Promise.all([
    backendData<{ workspace: Membership; details: { createdAt: string; updatedAt: string } }>(ws),
    backendData<{ members: WorkspaceMember[] }>(`${ws}/members`),
    backendData<{ memories: MemoryView[] }>(`${ws}/agent/memories`)
      .then((r) => r.memories)
      .catch(() => null),
    backendData<{ settings: OutreachSettings }>(`${ws}/outreach-settings`)
      .then((r) => r.settings)
      .catch(() => null),
  ]);
  const details = { name: workspace.name, slug: workspace.slug, createdAt: dates.createdAt };
  const can = permissionsFor(active.role);
  const ownerCount = members.filter((m) => m.role === 'owner').length;
  const label = (m: { displayName: string | null; email: string | null }) =>
    m.displayName ?? m.email ?? 'Unknown member';
  const transferCandidates = members
    .filter((m) => m.userId !== viewer.user.id && m.role !== 'owner')
    .map((m) => ({
      userId: m.userId,
      label: m.displayName && m.email ? `${m.displayName} (${m.email})` : label(m),
    }));
  const leaveBlocked = leaveRefusal(active.role, ownerCount) !== null;

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        eyebrow="Settings"
        title="Workspace settings"
        description={
          <>
            <strong className="font-semibold text-ink">{active.name}</strong> · you are{' '}
            {active.role === 'member' ? 'a member' : `an ${active.role}`}
          </>
        }
      />
      <SettingsTabs current="workspace" />

      <Card>
        <h2 id="emails" className="text-base font-semibold tracking-tight text-ink sm:text-lg">
          Emails
        </h2>
        <p className="mb-4 mt-1 text-sm text-muted">
          ZUILT writes a tailored email to each company it finds and sends it from your Gmail
          (Settings → Integrations). These limits always apply.
        </p>
        {outreach ? (
          <OutreachSettingsForm workspaceId={active.workspaceId} initial={outreach} />
        ) : (
          <Alert tone="info">Email settings could not be loaded right now.</Alert>
        )}
      </Card>

      <Card>
        <h2
          id="assistant-memory"
          className="text-base font-semibold tracking-tight text-ink sm:text-lg"
        >
          Assistant memory
        </h2>
        <p className="mb-4 mt-1 text-sm text-muted">
          Preferences and facts you asked ZUILT to remember. Only you can see them; the assistant
          uses them in every conversation in this workspace.
        </p>
        {memories ? (
          <AssistantMemorySettings workspaceId={active.workspaceId} initial={memories} />
        ) : (
          <Alert tone="info">Your assistant memory could not be loaded right now.</Alert>
        )}
      </Card>

      <Card>
        <h2 className="text-base font-semibold tracking-tight text-ink sm:text-lg">General</h2>
        {can.canEditSettings ? (
          <div className="mt-4">
            <RenameWorkspaceForm workspaceId={active.workspaceId} currentName={details.name} />
          </div>
        ) : (
          <p className="mt-2 text-sm text-muted">
            Only owners and admins can change workspace settings.
          </p>
        )}
        <dl className="mt-6 grid gap-4 text-sm sm:grid-cols-2">
          {!can.canEditSettings ? (
            <div>
              <dt className="text-muted">Name</dt>
              <dd className="font-medium">{details.name}</dd>
            </div>
          ) : null}
          <div>
            <dt className="text-muted">Workspace ID</dt>
            <dd className="break-all font-mono text-xs">{details.slug}</dd>
          </div>
          <div>
            <dt className="text-muted">Created</dt>
            <dd className="font-medium">{dateFormat.format(new Date(details.createdAt))}</dd>
          </div>
        </dl>
      </Card>

      <Card>
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <h2 className="text-base font-semibold tracking-tight text-ink sm:text-lg">
              Integrations
            </h2>
            <p className="text-sm text-muted">
              Connect your Gmail (send-only) so ZUILT can send the emails you approve.
            </p>
          </div>
          <Link
            href={'/app/settings/integrations' as Route}
            className="inline-flex h-10 items-center justify-center gap-2 rounded-control border border-line-strong bg-white px-4 text-sm font-semibold text-ink shadow-sm transition-colors hover:bg-slate-50"
          >
            Manage integrations
          </Link>
        </div>
      </Card>

      <Card>
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <h2 className="text-base font-semibold tracking-tight text-ink sm:text-lg">Members</h2>
            <p className="text-sm text-muted">
              {members.length} {members.length === 1 ? 'person' : 'people'} in this workspace.
            </p>
          </div>
          {can.canInvite ? (
            <Link
              href="/app/invite"
              className="inline-flex h-10 items-center justify-center gap-2 rounded-control bg-brand px-4 text-sm font-semibold text-white shadow-sm transition-colors hover:bg-brand-700"
            >
              Invite people
            </Link>
          ) : null}
        </div>
        <ul className="mt-4 divide-y divide-line">
          {members.map((m) => {
            const isSelf = m.userId === viewer.user.id;
            const assignable =
              isSelf && m.role === 'owner' && ownerCount <= 1
                ? [] // the last owner cannot step down; transfer ownership instead
                : assignableRoles(active.role, m.role);
            const canRemove =
              !isSelf &&
              removalRefusal({ caller: active.role, target: m.role, isSelf, ownerCount }) === null;
            return (
              <li
                key={m.userId}
                className="flex flex-col gap-3 py-4 sm:flex-row sm:items-center sm:justify-between"
              >
                <div className="min-w-0">
                  <p className="truncate text-sm font-medium">
                    {label(m)}
                    {isSelf ? <span className="text-muted"> (you)</span> : null}
                  </p>
                  <p className="truncate text-xs text-muted">
                    {m.displayName && m.email ? `${m.email} · ` : ''}
                    <span className="capitalize">{m.role}</span> · joined{' '}
                    {dateFormat.format(new Date(m.joinedAt))}
                  </p>
                </div>
                <MemberActions
                  workspaceId={active.workspaceId}
                  userId={m.userId}
                  memberLabel={label(m)}
                  currentRole={m.role}
                  assignable={assignable}
                  canRemove={canRemove}
                />
              </li>
            );
          })}
        </ul>
        <p className="mt-4 text-xs leading-relaxed text-muted">
          Owners manage everything, including other owners. Admins rename the workspace, invite
          people and manage members and admins. Members use the workspace. A workspace always keeps
          at least one owner.
        </p>
      </Card>

      {can.canTransferOwnership ? (
        <Card>
          <h2 className="text-base font-semibold tracking-tight text-ink sm:text-lg">
            Transfer ownership
          </h2>
          <p className="mt-1 text-sm text-muted">
            Make another member the owner. You become an admin.
          </p>
          <div className="mt-4">
            {transferCandidates.length > 0 ? (
              <TransferOwnershipForm
                workspaceId={active.workspaceId}
                candidates={transferCandidates}
              />
            ) : (
              <p className="text-sm text-muted">
                Invite someone first: there is no other member to hand ownership to.
              </p>
            )}
          </div>
        </Card>
      ) : null}

      <Card>
        <h2 className="text-base font-semibold tracking-tight text-ink sm:text-lg">
          Leave workspace
        </h2>
        {leaveBlocked ? (
          <Alert tone="info">
            You are the only owner, so you cannot leave yet. Transfer ownership or make another
            member an owner first{can.canDeleteWorkspace ? ', or delete the workspace' : ''}.
          </Alert>
        ) : (
          <>
            <p className="mb-4 mt-1 text-sm text-muted">
              You lose access to everything in {active.name} straight away.
            </p>
            <LeaveWorkspaceButton workspaceId={active.workspaceId} workspaceName={active.name} />
          </>
        )}

        {can.canDeleteWorkspace ? (
          <div className="mt-8 border-t border-line pt-6">
            <h2 className="text-lg font-semibold text-red-700">Delete workspace</h2>
            <p className="mb-4 mt-1 text-sm text-muted">
              Permanently deletes {active.name}, its memberships and open invitations for everyone.
              This cannot be undone.
            </p>
            <DeleteWorkspaceForm workspaceId={active.workspaceId} workspaceName={details.name} />
          </div>
        ) : null}
      </Card>
    </div>
  );
}
