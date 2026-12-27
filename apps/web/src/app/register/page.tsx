import type { Metadata, Route } from 'next';
import { redirect } from 'next/navigation';
import { RegisterForm } from '@/components/auth-forms';
import { Brand, Card, NotConfiguredNotice, PageShell } from '@/components/ui';
import { safeNextPath } from '@/lib/auth/redirects';
import { emailSchema } from '@zuilt/workspaces/schemas';
import { getViewer } from '@/lib/server/viewer';

export const metadata: Metadata = { title: 'Create account' };
export const dynamic = 'force-dynamic';

export default async function RegisterPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = await searchParams;
  const next = safeNextPath(params.next, '/onboarding');
  const viewer = await getViewer();
  if (viewer.status === 'signed_in') redirect(next as Route);
  const email = emailSchema.safeParse(params.email);

  return (
    <PageShell>
      <Brand />
      <Card>
        <h1 className="mb-1 text-2xl font-bold tracking-tight">Create your account</h1>
        <p className="mb-6 text-sm text-muted">
          Next you will create a workspace, or join one you were invited to.
        </p>
        {viewer.status === 'not_configured' ? (
          <NotConfiguredNotice />
        ) : (
          <RegisterForm next={next} email={email.success ? email.data : undefined} />
        )}
      </Card>
    </PageShell>
  );
}
