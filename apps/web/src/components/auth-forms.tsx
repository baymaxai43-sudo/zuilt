'use client';

import type { Route } from 'next';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState, type FormEvent } from 'react';
import { api, fieldError, type ApiFailure } from '@/lib/client/api';
import { Alert, Button, Field, Spinner } from './ui';

export function LoginForm({ next }: { next: string }) {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<ApiFailure | null>(null);

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setPending(true);
    setFailure(null);
    const res = await api<{ next: string }>('/api/auth/login', {
      body: { email: form.get('email'), password: form.get('password'), next },
    });
    if (!res.ok) {
      setFailure(res);
      setPending(false);
      return;
    }
    router.replace(res.data.next as Route);
    router.refresh();
  }

  return (
    <form onSubmit={onSubmit} className="flex flex-col gap-4" noValidate>
      {failure && failure.error.code !== 'VALIDATION_ERROR' ? (
        <Alert>{failure.error.message}</Alert>
      ) : null}
      <Field
        id="email"
        name="email"
        type="email"
        label="Email"
        autoComplete="email"
        required
        error={fieldError(failure, 'email')}
      />
      <Field
        id="password"
        name="password"
        type="password"
        label="Password"
        autoComplete="current-password"
        required
        error={fieldError(failure, 'password')}
      />
      <Button type="submit" size="lg" disabled={pending} className="mt-1">
        {pending ? <Spinner /> : null}
        {pending ? 'Signing in…' : 'Sign in'}
      </Button>
      <p className="text-center text-sm text-muted">
        New to ZUILT?{' '}
        <Link
          className="font-semibold text-ink underline underline-offset-4"
          href={`/register?next=${encodeURIComponent(next)}` as Route}
        >
          Create an account
        </Link>
      </p>
    </form>
  );
}

export function RegisterForm({ next, email }: { next: string; email?: string | undefined }) {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<ApiFailure | null>(null);
  const [sentTo, setSentTo] = useState<string | null>(null);

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const displayName = String(form.get('displayName') ?? '').trim();
    setPending(true);
    setFailure(null);
    const res = await api<{ status: 'signed_in' | 'confirmation_required'; next: string }>(
      '/api/auth/register',
      {
        body: {
          email: form.get('email'),
          password: form.get('password'),
          ...(displayName ? { displayName } : {}),
          next,
        },
      },
    );
    setPending(false);
    if (!res.ok) {
      setFailure(res);
      return;
    }
    if (res.data.status === 'signed_in') {
      router.replace(res.data.next as Route);
      router.refresh();
      return;
    }
    setSentTo(String(form.get('email')));
  }

  if (sentTo) {
    return (
      <Alert tone="success">
        Check your inbox. If <strong>{sentTo}</strong> can be registered, we sent a confirmation
        link to it. Open the link on this device to finish creating your account.
      </Alert>
    );
  }

  return (
    <form onSubmit={onSubmit} className="flex flex-col gap-4" noValidate>
      {failure && failure.error.code !== 'VALIDATION_ERROR' ? (
        <Alert>{failure.error.message}</Alert>
      ) : null}
      <Field
        id="displayName"
        name="displayName"
        label="Your name"
        autoComplete="name"
        maxLength={80}
        error={fieldError(failure, 'displayName')}
      />
      <Field
        id="email"
        name="email"
        type="email"
        label="Email"
        autoComplete="email"
        required
        defaultValue={email}
        error={fieldError(failure, 'email')}
      />
      <Field
        id="password"
        name="password"
        type="password"
        label="Password"
        autoComplete="new-password"
        required
        minLength={8}
        maxLength={72}
        hint="At least 8 characters."
        error={fieldError(failure, 'password')}
      />
      <Button type="submit" size="lg" disabled={pending} className="mt-1">
        {pending ? <Spinner /> : null}
        {pending ? 'Creating account…' : 'Create account'}
      </Button>
      <p className="text-center text-sm text-muted">
        Already have an account?{' '}
        <Link
          className="font-semibold text-ink underline underline-offset-4"
          href={`/login?next=${encodeURIComponent(next)}` as Route}
        >
          Sign in
        </Link>
      </p>
    </form>
  );
}

export function SignOutButton() {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  return (
    <Button
      variant="ghost"
      size="sm"
      disabled={pending}
      onClick={async () => {
        setPending(true);
        await api('/api/auth/logout', { body: {} });
        router.replace('/login');
        router.refresh();
      }}
    >
      {pending ? 'Signing out…' : 'Sign out'}
    </Button>
  );
}
