import { Brand, ButtonLink } from '@/components/ui';

export default function NotFound() {
  return (
    <main className="relative grid min-h-dvh place-items-center overflow-hidden bg-surface px-6">
      <div
        aria-hidden
        className="bg-grid absolute inset-0 [mask-image:radial-gradient(50%_50%_at_50%_45%,black,transparent)]"
      />
      <div className="relative flex max-w-md flex-col items-center text-center">
        <Brand />
        <p className="mt-10 text-7xl font-bold tracking-tighter text-gradient">404</p>
        <h1 className="mt-4 text-2xl font-bold tracking-tight text-ink">Page not found</h1>
        <p className="mt-2 text-sm leading-relaxed text-muted">
          The page you are looking for does not exist or has moved.
        </p>
        <ButtonLink href="/" className="mt-8">
          Back to the home page
        </ButtonLink>
      </div>
    </main>
  );
}
