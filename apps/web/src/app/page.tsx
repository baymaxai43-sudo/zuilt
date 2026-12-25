import Link from 'next/link';
import { APP_DESCRIPTION, APP_NAME } from '@zuilt/config';

/**
 * Public landing page. Static: it does not read the session. Signed-in visitors
 * going to /login are sent on to the app. Nothing here shows sample data.
 */
export default function HomePage() {
  return (
    <main className="mx-auto flex min-h-dvh max-w-2xl flex-col justify-center gap-6 px-6 py-16">
      <p className="text-sm font-semibold uppercase tracking-widest text-brand">Early access</p>
      <h1 className="text-4xl font-bold tracking-tight sm:text-5xl">{APP_NAME}</h1>
      <p className="text-lg leading-relaxed text-muted">{APP_DESCRIPTION}</p>
      <div className="flex flex-col gap-3 sm:flex-row">
        <Link
          href="/register"
          className="inline-flex items-center justify-center rounded-lg bg-brand px-5 py-2.5 text-sm font-semibold text-white hover:bg-indigo-700"
        >
          Create an account
        </Link>
        <Link
          href="/login"
          className="inline-flex items-center justify-center rounded-lg border border-slate-300 px-5 py-2.5 text-sm font-semibold text-ink hover:bg-slate-50"
        >
          Sign in
        </Link>
      </div>
      <p className="text-sm text-muted">
        ZUILT is being built in milestones. Accounts and workspaces are open; profiles, CVs,
        campaigns and the assistant follow.
      </p>
    </main>
  );
}
