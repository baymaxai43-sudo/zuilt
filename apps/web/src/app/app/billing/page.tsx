import type { Metadata } from 'next';
import { Badge, PageHeader, SettingsRow, SettingsSection } from '@/components/ui';
import { requireAppViewer } from '@/lib/server/viewer';

export const metadata: Metadata = { title: 'Billing' };
export const dynamic = 'force-dynamic';

/** Billing. Plans and payments are not set up yet, so nothing is charged. */
export default async function BillingPage() {
  const viewer = await requireAppViewer('/app/billing');
  return (
    <div className="flex flex-col gap-7">
      <PageHeader eyebrow={viewer.active.name} title="Billing" />
      <SettingsSection
        title="Plan"
        description="Paid plans are not set up yet, so this workspace is not charged."
      >
        <SettingsRow label="Early access" hint="Everything in ZUILT, free while in early access.">
          <Badge tone="success" dot>
            Active
          </Badge>
        </SettingsRow>
        <SettingsRow label="Payment method" hint="No payment method on file.">
          <span className="text-sm text-muted">None</span>
        </SettingsRow>
        <SettingsRow label="Invoices" hint="Nothing has been charged, so there are no invoices.">
          <span className="text-sm text-muted">None</span>
        </SettingsRow>
      </SettingsSection>
    </div>
  );
}
