'use client';

import type { Route } from 'next';
import { useRouter } from 'next/navigation';
import { useState, type FormEvent } from 'react';
import { api, fieldError, type ApiFailure } from '@/lib/client/api';
import { Alert, Button, Field } from './ui';

/**
 * Client forms for /app/settings. They only offer what the server said the caller
 * may do; every action is re-checked by the API (requireMembership + role) and by
 * the database functions, so these components carry no authority of their own.
 */

type Role = 'owner' | 'admin' | 'member';

const selectClass =
  'rounded-control border border-line-strong bg-white px-3.5 py-2.5 text-sm text-ink shadow-[0_1px_2px_rgb(15_23_42/0.04)] outline-none transition placeholder:text-subtle hover:border-slate-400 focus:border-brand focus:ring-4 focus:ring-brand/15';

export function RenameWorkspaceForm({
  workspaceId,
  currentName,
}: {
  workspaceId: string;
  currentName: string;
}) {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<ApiFailure | null>(null);
  const [saved, setSaved] = useState(false);

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setPending(true);
    setFailure(null);
    setSaved(false);
    const res = await api(`/api/workspaces/${workspaceId}`, {
      method: 'PATCH',
      body: { name: form.get('name') },
    });
    setPending(false);
    if (!res.ok) {
      setFailure(res);
      return;
    }
    setSaved(true);
    router.refresh();
  }

  return (
    <form onSubmit={onSubmit} className="flex flex-col gap-4" noValidate>
      {failure && failure.error.code !== 'VALIDATION_ERROR' ? (
        <Alert>{failure.error.message}</Alert>
      ) : null}
      {saved ? <Alert tone="success">Workspace name saved.</Alert> : null}
      <Field
        id="workspace-name"
        name="name"
        label="Workspace name"
        defaultValue={currentName}
        required
        maxLength={80}
        error={fieldError(failure, 'name')}
      />
      <div>
        <Button type="submit" disabled={pending}>
          {pending ? 'Saving…' : 'Save name'}
        </Button>
      </div>
    </form>
  );
}

export function MemberActions({
  workspaceId,
  userId,
  memberLabel,
  currentRole,
  assignable,
  canRemove,
}: {
  workspaceId: string;
  userId: string;
  memberLabel: string;
  currentRole: Role;
  assignable: Role[];
  canRemove: boolean;
}) {
  const router = useRouter();
  const [role, setRole] = useState<Role>(currentRole);
  const [pending, setPending] = useState<'role' | 'remove' | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function saveRole() {
    setPending('role');
    setError(null);
    const res = await api(`/api/workspaces/${workspaceId}/members/${userId}`, {
      method: 'PATCH',
      body: { role },
    });
    setPending(null);
    if (!res.ok) {
      setError(res.error.message);
      setRole(currentRole);
      return;
    }
    router.refresh();
  }

  async function remove() {
    if (!window.confirm(`Remove ${memberLabel} from this workspace? They lose access at once.`))
      return;
    setPending('remove');
    setError(null);
    const res = await api(`/api/workspaces/${workspaceId}/members/${userId}`, {
      method: 'DELETE',
    });
    setPending(null);
    if (!res.ok) {
      setError(res.error.message);
      return;
    }
    router.refresh();
  }

  if (assignable.length === 0 && !canRemove) return null;

  return (
    <div className="flex flex-col items-stretch gap-2 sm:items-end">
      <div className="flex flex-wrap items-center gap-2">
        {assignable.length > 0 ? (
          <>
            <label className="sr-only" htmlFor={`role-${userId}`}>
              Role for {memberLabel}
            </label>
            <select
              id={`role-${userId}`}
              value={role}
              onChange={(e) => setRole(e.target.value as Role)}
              disabled={pending !== null}
              className={selectClass}
            >
              {assignable.map((r) => (
                <option key={r} value={r}>
                  {r.charAt(0).toUpperCase() + r.slice(1)}
                </option>
              ))}
            </select>
            {role !== currentRole ? (
              <Button variant="secondary" onClick={saveRole} disabled={pending !== null}>
                {pending === 'role' ? 'Saving…' : 'Save'}
              </Button>
            ) : null}
          </>
        ) : null}
        {canRemove ? (
          <Button variant="ghost" onClick={remove} disabled={pending !== null}>
            {pending === 'remove' ? 'Removing…' : 'Remove'}
          </Button>
        ) : null}
      </div>
      {error ? (
        <p role="alert" className="text-sm text-red-600">
          {error}
        </p>
      ) : null}
    </div>
  );
}

export function TransferOwnershipForm({
  workspaceId,
  candidates,
}: {
  workspaceId: string;
  candidates: { userId: string; label: string }[];
}) {
  const router = useRouter();
  const [userId, setUserId] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const target = candidates.find((c) => c.userId === userId);
    if (!target) {
      setError('Choose a member.');
      return;
    }
    if (
      !window.confirm(
        `Make ${target.label} the owner? You will become an admin and can no longer delete the workspace or manage owners.`,
      )
    )
      return;
    setPending(true);
    setError(null);
    const res = await api(`/api/workspaces/${workspaceId}/transfer-ownership`, {
      body: { userId },
    });
    setPending(false);
    if (!res.ok) {
      setError(res.error.message);
      return;
    }
    router.refresh();
  }

  return (
    <form onSubmit={onSubmit} className="flex flex-col gap-3 sm:flex-row sm:items-end">
      <div className="flex min-w-0 flex-1 flex-col gap-1.5">
        <label htmlFor="transfer-to" className="text-sm font-medium text-ink">
          New owner
        </label>
        <select
          id="transfer-to"
          value={userId}
          onChange={(e) => setUserId(e.target.value)}
          className={selectClass}
        >
          <option value="">Choose a member…</option>
          {candidates.map((c) => (
            <option key={c.userId} value={c.userId}>
              {c.label}
            </option>
          ))}
        </select>
      </div>
      <Button type="submit" variant="secondary" disabled={pending || userId === ''}>
        {pending ? 'Transferring…' : 'Transfer ownership'}
      </Button>
      {error ? (
        <p role="alert" className="text-sm text-red-600 sm:basis-full">
          {error}
        </p>
      ) : null}
    </form>
  );
}

export function LeaveWorkspaceButton({
  workspaceId,
  workspaceName,
}: {
  workspaceId: string;
  workspaceName: string;
}) {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <div className="flex flex-col gap-2">
      {error ? <Alert>{error}</Alert> : null}
      <div>
        <Button
          variant="secondary"
          disabled={pending}
          onClick={async () => {
            if (
              !window.confirm(`Leave ${workspaceName}? You will need a new invitation to return.`)
            )
              return;
            setPending(true);
            setError(null);
            const res = await api(`/api/workspaces/${workspaceId}/leave`, { body: {} });
            if (!res.ok) {
              setPending(false);
              setError(res.error.message);
              return;
            }
            // /app sends users without a workspace to onboarding.
            router.replace('/app' as Route);
            router.refresh();
          }}
        >
          {pending ? 'Leaving…' : 'Leave workspace'}
        </Button>
      </div>
    </div>
  );
}

export function DeleteWorkspaceForm({
  workspaceId,
  workspaceName,
}: {
  workspaceId: string;
  workspaceName: string;
}) {
  const router = useRouter();
  const [confirmName, setConfirmName] = useState('');
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<ApiFailure | null>(null);

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setPending(true);
    setFailure(null);
    const res = await api(`/api/workspaces/${workspaceId}`, {
      method: 'DELETE',
      body: { confirmName },
    });
    if (!res.ok) {
      setPending(false);
      setFailure(res);
      return;
    }
    router.replace('/app' as Route);
    router.refresh();
  }

  return (
    <form onSubmit={onSubmit} className="flex flex-col gap-4" noValidate>
      {failure ? <Alert>{failure.error.message}</Alert> : null}
      <Field
        id="confirm-name"
        name="confirmName"
        label={`Type “${workspaceName}” to confirm`}
        autoComplete="off"
        value={confirmName}
        onChange={(e) => setConfirmName(e.target.value)}
      />
      <div>
        <Button
          type="submit"
          variant="danger"
          disabled={pending || confirmName.trim() !== workspaceName}
        >
          {pending ? 'Deleting…' : 'Delete workspace'}
        </Button>
      </div>
    </form>
  );
}
