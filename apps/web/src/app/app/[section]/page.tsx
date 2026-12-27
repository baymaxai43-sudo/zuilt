import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { Badge, ButtonLink, Icon, PageHeader, type IconName } from '@/components/ui';
import { isSectionSlug, UPCOMING_SECTIONS, type SectionSlug } from '@/lib/navigation';
import { requireAppViewer } from '@/lib/server/viewer';

export const dynamic = 'force-dynamic';

type Props = { params: Promise<{ section: string }> };

const ICONS: Record<SectionSlug, IconName> = {
  opportunities: 'search',
  applications: 'send',
  integrations: 'plug',
  billing: 'card',
};

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { section } = await params;
  return { title: isSectionSlug(section) ? UPCOMING_SECTIONS[section].label : 'Not found' };
}

/**
 * Navigation sections whose milestone has not shipped yet. They say so plainly and
 * show no sample data (spec §19 rule 9). Unknown slugs are 404s.
 */
export default async function UpcomingSectionPage({ params }: Props) {
  const { section } = await params;
  if (!isSectionSlug(section)) notFound();
  const viewer = await requireAppViewer(`/app/${section}`);
  const info = UPCOMING_SECTIONS[section];

  return (
    <div className="flex flex-col gap-6">
      <PageHeader eyebrow={viewer.active.name} title={info.label} />
      <div className="relative overflow-hidden rounded-card border border-line bg-white px-6 py-14 text-center shadow-card">
        <div
          aria-hidden
          className="bg-grid absolute inset-0 [mask-image:radial-gradient(50%_60%_at_50%_30%,black,transparent)]"
        />
        <div className="relative mx-auto flex max-w-lg flex-col items-center">
          <span className="grid h-14 w-14 place-items-center rounded-2xl bg-gradient-to-br from-brand-500 to-violet-600 text-white shadow-glow">
            <Icon name={ICONS[section]} className="h-6 w-6" />
          </span>
          <Badge tone="warning" className="mt-6">
            Coming in milestone {info.milestone}
          </Badge>
          <h2 className="mt-4 text-xl font-semibold tracking-tight text-ink">Not available yet</h2>
          <p className="mt-2 text-sm leading-relaxed text-muted">{info.summary}</p>
          <p className="mt-2 text-sm leading-relaxed text-muted">
            This section is part of a later milestone. Nothing is shown here until it works with
            your real data.
          </p>
          <ButtonLink href="/app" variant="secondary" className="mt-8">
            Back to overview
          </ButtonLink>
        </div>
      </div>
    </div>
  );
}
