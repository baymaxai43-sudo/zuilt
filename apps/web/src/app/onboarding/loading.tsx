import { PageShell, Skeleton } from '@/components/ui';

export default function OnboardingLoading() {
  return (
    <PageShell>
      <div role="status" aria-live="polite" className="flex flex-col gap-4">
        <span className="sr-only">Loading…</span>
        <Skeleton className="h-7 w-28" />
        <div className="rounded-card border border-line bg-white p-7 shadow-card">
          <Skeleton className="h-6 w-48" />
          <Skeleton className="mt-4 h-3 w-full" />
          <Skeleton className="mt-2 h-3 w-4/5" />
          <Skeleton className="mt-6 h-10 w-full" />
        </div>
      </div>
    </PageShell>
  );
}
