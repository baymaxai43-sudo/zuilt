'use client';

/** Generic error boundary: never shows error details (they are in the server logs). */
export default function ErrorPage({
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  return (
    <main className="mx-auto flex min-h-dvh max-w-md flex-col justify-center gap-4 px-6 py-16">
      <p className="text-sm font-semibold uppercase tracking-widest text-brand">ZUILT</p>
      <h1 className="text-2xl font-bold tracking-tight">Something went wrong</h1>
      <p className="text-sm text-muted">
        We could not load this page. Try again; if it keeps happening, the service may not be fully
        configured yet.
      </p>
      <button
        onClick={reset}
        className="self-start rounded-lg bg-brand px-4 py-2 text-sm font-semibold text-white hover:bg-indigo-700"
      >
        Try again
      </button>
    </main>
  );
}
