'use client';

import { Brand, Button } from '@/components/ui';

/** Generic error boundary: never shows error details (they are in the server logs). */
export default function ErrorPage({
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  return (
    <main className="relative grid min-h-dvh place-items-center overflow-hidden bg-surface px-6 py-16">
      <div className="relative flex max-w-md flex-col items-center text-center">
        <Brand />
        <span className="mt-10 grid h-14 w-14 place-items-center rounded-2xl bg-red-50 text-red-600 ring-1 ring-red-100">
          <svg aria-hidden viewBox="0 0 24 24" className="h-6 w-6" fill="none">
            <path
              d="M12 8v5m0 3h.01M10.3 3.9 2.4 17.6A2 2 0 0 0 4.1 20.6h15.8a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z"
              stroke="currentColor"
              strokeWidth="1.8"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        </span>
        <h1 className="mt-5 text-2xl font-bold tracking-tight text-ink">Something went wrong</h1>
        <p className="mt-2 text-sm leading-relaxed text-muted">
          We could not load this page. Try again; if it keeps happening, the service may not be
          fully configured yet.
        </p>
        <Button onClick={reset} className="mt-8">
          Try again
        </Button>
      </div>
    </main>
  );
}
