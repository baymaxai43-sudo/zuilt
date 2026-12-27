'use client';

import { Button } from '@/components/ui';

/**
 * Error boundary inside the app shell, so the navigation stays usable. Never shows
 * error details (they are in the server logs).
 */
export default function AppError({
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  return (
    <div
      role="alert"
      className="flex flex-col items-center rounded-card border border-line bg-white px-6 py-14 text-center shadow-card"
    >
      <span className="grid h-12 w-12 place-items-center rounded-2xl bg-red-50 text-red-600 ring-1 ring-red-100">
        <svg aria-hidden viewBox="0 0 24 24" className="h-5 w-5" fill="none">
          <path
            d="M12 8v5m0 3h.01M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0Z"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
          />
        </svg>
      </span>
      <h1 className="mt-4 text-lg font-semibold text-ink">This page could not load</h1>
      <p className="mt-1 max-w-sm text-sm leading-relaxed text-muted">
        Something went wrong while loading your data. Try again in a moment.
      </p>
      <Button onClick={reset} variant="secondary" className="mt-6">
        Try again
      </Button>
    </div>
  );
}
