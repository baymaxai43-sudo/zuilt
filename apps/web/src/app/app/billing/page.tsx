import type { Metadata } from 'next';
import { Card, PageHeader } from '@/components/ui';
import { requireAppViewer } from '@/lib/server/viewer';

export const metadata: Metadata = { title: 'Billing' };
export const dynamic = 'force-dynamic';

/** Billing. Plans and payments are not set up yet, so nothing is charged. */
export default async function BillingPage() {
  const viewer = await requireAppViewer('/app/billing');
  return (
    <div className="flex flex-col gap-6">
      <PageHeader eyebrow={viewer.active.name} title="Billing" />
      <Card>
        <h2 className="text-base font-semibold text-ink">Plan</h2>
        <p className="mt-1 text-sm text-muted">
          Early access. Paid plans are not set up yet, so this workspace is not charged and has no
          payment method on file.
        </p>
      </Card>
    </div>
  );
}
