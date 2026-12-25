import Link from 'next/link';

export default function NotFound() {
  return (
    <main className="mx-auto flex min-h-dvh max-w-2xl flex-col justify-center gap-4 px-6">
      <h1 className="text-2xl font-semibold">Page not found</h1>
      <Link href="/" className="text-brand underline underline-offset-4">
        Back to the home page
      </Link>
    </main>
  );
}
