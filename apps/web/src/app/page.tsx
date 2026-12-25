import { APP_DESCRIPTION, APP_NAME } from '@zuilt/config';

/**
 * Public placeholder. The signed-in app shell (workspace switcher, navigation,
 * overview) arrives with authentication and workspaces in M2/M3. Nothing here
 * shows sample or invented data.
 */
export default function HomePage() {
  return (
    <main className="mx-auto flex min-h-dvh max-w-2xl flex-col justify-center gap-6 px-6 py-16">
      <p className="text-sm font-semibold uppercase tracking-widest text-brand">In development</p>
      <h1 className="text-4xl font-bold tracking-tight sm:text-5xl">{APP_NAME}</h1>
      <p className="text-lg leading-relaxed text-muted">{APP_DESCRIPTION}</p>
      <p className="text-sm text-muted">
        The platform is being built in milestones. Accounts and workspaces are not open yet.
      </p>
    </main>
  );
}
