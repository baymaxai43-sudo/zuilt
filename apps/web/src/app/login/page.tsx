import type { Metadata, Route } from 'next';
import { redirect } from 'next/navigation';
import { LoginForm } from '@/components/auth-forms';
import { Alert, Brand, Card, NotConfiguredNotice, PageShell } from '@/components/ui';
import { safeNextPath } from '@/lib/auth/redirects';
import { getViewer } from '@/lib/server/viewer';

export const metadata: Metadata = { title: 'Sign in' };
export const dynamic = 'force-dynamic';

const ERRORS: Record<string, string> = {
  link_invalid: 'That link is invalid or has expired. Sign in, or request a new link.',
};

export default async function LoginPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = await searchParams;
  const next = safeNextPath(params.next);
  const viewer = await getViewer();
  if (viewer.status === 'signed_in') redirect(next as Route);
  const error = typeof params.error === 'string' ? ERRORS[params.error] : undefined;

  return (
    <PageShell>
      <Brand />
      <Card>
        <h1 className="mb-6 text-2xl font-bold tracking-tight">Sign in</h1>
        <div className="flex flex-col gap-4">
          {error ? <Alert>{error}</Alert> : null}
          {viewer.status === 'not_configured' ? <NotConfiguredNotice /> : <LoginForm next={next} />}
        </div>
      </Card>
    </PageShell>
  );
}
