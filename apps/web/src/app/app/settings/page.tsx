import type { Metadata, Route } from 'next';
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
import {
  Alert,
  ButtonLink,
  PageHeader,
  SettingsRow,
  SettingsSection,
} from '@/components/ui';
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
    <div className="flex flex-col gap-7">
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

      <SettingsSection
        id="emails"
        title="Emails"
        description="ZUILT writes a tailored email to each company it finds and sends it from your Gmail (Settings → Integrations). These limits always apply."
      >
        <div className="px-4 py-4 sm:px-5">
          {outreach ? (
            <OutreachSettingsForm workspaceId={active.workspaceId} initial={outreach} />
          ) : (
            <Alert tone="info">Email settings could not be loaded right now.</Alert>
          )}
        </div>
      </SettingsSection>

      <SettingsSection
        id="assistant-memory"
        title="Assistant memory"
        description="Preferences and facts you asked ZUILT to remember. Only you can see them; the assistant uses them in every conversation in this workspace."
      >
        <div className="px-4 py-4 sm:px-5">
          {memories ? (
            <AssistantMemorySettings workspaceId={active.workspaceId} initial={memories} />
          ) : (
            <Alert tone="info">Your assistant memory could not be loaded right now.</Alert>
          )}
        </div>
      </SettingsSection>

      <SettingsSection title="General">
        {can.canEditSettings ? (
          <SettingsRow stack>
            <RenameWorkspaceForm workspaceId={active.workspaceId} currentName={details.name} />
          </SettingsRow>
        ) : (
          <SettingsRow label="Name" hint="Only owners and admins can change workspace settings.">
            <span className="text-sm font-medium text-ink">{details.name}</span>
          </SettingsRow>
        )}
        <SettingsRow label="Workspace ID">
          <span className="break-all font-mono text-xs text-muted">{details.slug}</span>
        </SettingsRow>
        <SettingsRow label="Created">
          <span className="text-sm text-muted">
            {dateFormat.format(new Date(details.createdAt))}
          </span>
        </SettingsRow>
      </SettingsSection>

      <SettingsSection title="Integrations">
        <SettingsRow
          label="Gmail"
          hint="Connect your Gmail (send-only) so ZUILT can send the emails you approve."
        >
          <ButtonLink
            href={'/app/settings/integrations' as Route}
            variant="secondary"
            size="sm"
          >
            Manage integrations
          </ButtonLink>
        </SettingsRow>
      </SettingsSection>

      <SettingsSection
        title="Members"
        description="Owners manage everything, including other owners. Admins rename the workspace, invite people and manage members and admins. Members use the workspace. A workspace always keeps at least one owner."
      >
        <SettingsRow
          label={`${members.length} ${members.length === 1 ? 'person' : 'people'} in this workspace`}
        >
          {can.canInvite ? (
            <ButtonLink href="/app/invite" size="sm">
              Invite people
            </ButtonLink>
          ) : null}
        </SettingsRow>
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
            <div
              key={m.userId}
              className="flex flex-col gap-3 px-4 py-3.5 sm:flex-row sm:items-center sm:justify-between sm:px-5"
            >
              <div className="flex min-w-0 items-center gap-3">
                <span
                  aria-hidden
                  className="grid h-9 w-9 shrink-0 place-items-center rounded-full bg-ink text-sm font-semibold text-white"
                >
                  {label(m).slice(0, 1).toUpperCase()}
                </span>
                <div className="min-w-0">
                  <p className="truncate text-[15px] font-medium text-ink">
                    {label(m)}
                    {isSelf ? <span className="text-muted"> (you)</span> : null}
                  </p>
                  <p className="truncate text-xs text-muted">
                    {m.displayName && m.email ? `${m.email} · ` : ''}
                    <span className="capitalize">{m.role}</span> · joined{' '}
                    {dateFormat.format(new Date(m.joinedAt))}
                  </p>
                </div>
              </div>
              <MemberActions
                workspaceId={active.workspaceId}
                userId={m.userId}
                memberLabel={label(m)}
                currentRole={m.role}
                assignable={assignable}
                canRemove={canRemove}
              />
            </div>
          );
        })}
      </SettingsSection>

      {can.canTransferOwnership ? (
        <SettingsSection
          title="Transfer ownership"
          description="Make another member the owner. You become an admin."
        >
          <SettingsRow stack>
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
          </SettingsRow>
        </SettingsSection>
      ) : null}

      <SettingsSection title="Leave workspace">
        {leaveBlocked ? (
          <div className="px-4 py-4 sm:px-5">
            <Alert tone="info">
              You are the only owner, so you cannot leave yet. Transfer ownership or make another
              member an owner first{can.canDeleteWorkspace ? ', or delete the workspace' : ''}.
            </Alert>
          </div>
        ) : (
          <SettingsRow
            label={`Leave ${active.name}`}
            hint="You lose access to everything in it straight away."
          >
            <LeaveWorkspaceButton workspaceId={active.workspaceId} workspaceName={active.name} />
          </SettingsRow>
        )}
      </SettingsSection>

      {can.canDeleteWorkspace ? (
        <SettingsSection
          title="Delete workspace"
          tone="danger"
          description={`Permanently deletes ${active.name}, its memberships and open invitations for everyone. This cannot be undone.`}
        >
          <SettingsRow stack>
            <DeleteWorkspaceForm workspaceId={active.workspaceId} workspaceName={details.name} />
          </SettingsRow>
        </SettingsSection>
      ) : null}
    </div>
  );
}
