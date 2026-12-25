import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { Card } from '@/components/ui';
import { isSectionSlug, UPCOMING_SECTIONS } from '@/lib/navigation';
import { requireAppViewer } from '@/lib/server/viewer';

export const dynamic = 'force-dynamic';

type Props = { params: Promise<{ section: string }> };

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
      <div>
        <h1 className="text-2xl font-bold tracking-tight sm:text-3xl">{info.label}</h1>
        <p className="mt-1 text-sm text-muted">{viewer.active.name}</p>
      </div>
      <Card>
        <span className="inline-flex rounded-full bg-slate-100 px-2.5 py-1 text-xs font-medium text-muted">
          Coming in milestone {info.milestone}
        </span>
        <h2 className="mt-4 text-lg font-semibold">Not available yet</h2>
        <p className="mt-2 max-w-2xl text-sm leading-relaxed text-muted">{info.summary}</p>
        <p className="mt-2 max-w-2xl text-sm leading-relaxed text-muted">
          This section is part of a later milestone. Nothing is shown here until it works with your
          real data.
        </p>
        <Link href="/app" className="mt-6 inline-flex text-sm font-semibold text-brand">
          Back to overview
        </Link>
      </Card>
    </div>
  );
}
