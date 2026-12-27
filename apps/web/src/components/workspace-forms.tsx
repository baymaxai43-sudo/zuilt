'use client';

import type { Route } from 'next';
import { useRouter } from 'next/navigation';
import { useState, type FormEvent } from 'react';
import { api, fieldError, type ApiFailure } from '@/lib/client/api';
import { Alert, Button, Field } from './ui';

/** After creating or joining a workspace the onboarding router decides the next step. */
const AFTER_JOIN = '/onboarding' as Route;

export function CreateWorkspaceForm({ afterCreate = AFTER_JOIN }: { afterCreate?: Route } = {}) {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<ApiFailure | null>(null);

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setPending(true);
    setFailure(null);
    const res = await api('/api/workspaces', { body: { name: form.get('name') } });
    if (!res.ok) {
      setFailure(res);
      setPending(false);
      return;
    }
    router.replace(afterCreate);
    router.refresh();
  }

  return (
    <form onSubmit={onSubmit} className="flex flex-col gap-4" noValidate>
      {failure && failure.error.code !== 'VALIDATION_ERROR' ? (
        <Alert>{failure.error.message}</Alert>
      ) : null}
      <Field
        id="name"
        name="name"
        label="Workspace name"
        required
        maxLength={80}
        hint="For example your name, or the team you are job-hunting with."
        error={fieldError(failure, 'name')}
      />
      <Button type="submit" disabled={pending}>
        {pending ? 'Creating…' : 'Create workspace'}
      </Button>
    </form>
  );
}

export function AcceptInvitationButton({
  token,
  invitationId,
  label = 'Join workspace',
}: {
  token?: string;
  invitationId?: string;
  label?: string;
}) {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <div className="flex flex-col gap-2">
      {error ? <Alert>{error}</Alert> : null}
      <Button
        disabled={pending}
        onClick={async () => {
          setPending(true);
          setError(null);
          const res = await api('/api/invitations/accept', {
            body: token ? { token } : { invitationId },
          });
          if (!res.ok) {
            setError(res.error.message);
            setPending(false);
            return;
          }
          router.replace(AFTER_JOIN);
          router.refresh();
        }}
      >
        {pending ? 'Joining…' : label}
      </Button>
    </div>
  );
}

export function SkipCvButton() {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <div className="flex flex-col gap-2">
      {error ? <Alert>{error}</Alert> : null}
      <Button
        disabled={pending}
        onClick={async () => {
          setPending(true);
          const res = await api('/api/onboarding/cv', { body: { action: 'skip' } });
          if (!res.ok) {
            setError(res.error.message);
            setPending(false);
            return;
          }
          router.replace('/app');
          router.refresh();
        }}
      >
        {pending ? 'Continuing…' : 'Skip for now'}
      </Button>
    </div>
  );
}

export function InviteForm({ workspaceId }: { workspaceId: string }) {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<ApiFailure | null>(null);
  const [created, setCreated] = useState<{ email: string; url: string } | null>(null);
  const [copied, setCopied] = useState(false);

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const formEl = event.currentTarget;
    const form = new FormData(formEl);
    setPending(true);
    setFailure(null);
    setCopied(false);
    const res = await api<{ invitation: { email: string }; inviteUrl: string }>(
      `/api/workspaces/${workspaceId}/invitations`,
      { body: { email: form.get('email'), role: form.get('role') } },
    );
    setPending(false);
    if (!res.ok) {
      setFailure(res);
      return;
    }
    setCreated({ email: res.data.invitation.email, url: res.data.inviteUrl });
    formEl.reset();
    router.refresh();
  }

  return (
    <div className="flex flex-col gap-4">
      {created ? (
        <Alert tone="success">
          <p>
            Invitation created for <strong>{created.email}</strong>. Send them this link (it is
            shown only once and expires in 7 days). They must sign in with that email to join.
          </p>
          <div className="mt-2 flex flex-col gap-2 sm:flex-row">
            <input
              readOnly
              aria-label="Invitation link"
              value={created.url}
              className="min-w-0 flex-1 rounded-md border border-emerald-300 bg-white px-2 py-1 font-mono text-xs text-ink"
              onFocus={(e) => e.currentTarget.select()}
            />
            <Button
              type="button"
              variant="secondary"
              onClick={async () => {
                try {
                  await navigator.clipboard.writeText(created.url);
                  setCopied(true);
                } catch {
                  setCopied(false);
                }
              }}
            >
              {copied ? 'Copied' : 'Copy link'}
            </Button>
          </div>
        </Alert>
      ) : null}
      <form onSubmit={onSubmit} className="flex flex-col gap-4" noValidate>
        {failure && failure.error.code !== 'VALIDATION_ERROR' ? (
          <Alert>{failure.error.message}</Alert>
        ) : null}
        <Field
          id="email"
          name="email"
          type="email"
          label="Email address"
          required
          autoComplete="off"
          error={fieldError(failure, 'email')}
        />
        <div className="flex flex-col gap-1.5">
          <label htmlFor="role" className="text-sm font-medium text-ink">
            Role
          </label>
          <select
            id="role"
            name="role"
            defaultValue="member"
            className="rounded-control border border-line-strong bg-white px-3.5 py-2.5 text-base text-ink shadow-[0_1px_2px_rgb(15_23_42/0.04)] outline-none transition placeholder:text-subtle hover:border-slate-400 focus:border-brand focus:ring-4 focus:ring-brand/15"
          >
            <option value="member">Member</option>
            <option value="admin">Admin (can invite others)</option>
          </select>
        </div>
        <Button type="submit" disabled={pending}>
          {pending ? 'Creating invitation…' : 'Create invitation link'}
        </Button>
      </form>
    </div>
  );
}

export function RevokeInvitationButton({
  workspaceId,
  invitationId,
}: {
  workspaceId: string;
  invitationId: string;
}) {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  return (
    <Button
      variant="ghost"
      disabled={pending}
      onClick={async () => {
        setPending(true);
        await api(`/api/workspaces/${workspaceId}/invitations/${invitationId}`, {
          method: 'DELETE',
        });
        setPending(false);
        router.refresh();
      }}
    >
      {pending ? 'Revoking…' : 'Revoke'}
    </Button>
  );
}
