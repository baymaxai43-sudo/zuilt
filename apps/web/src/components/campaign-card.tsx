import type { Route } from 'next';
import Link from 'next/link';
import type { CampaignView } from '@zuilt/campaigns';
import { AUTOMATION_MODE_COPY, optionLabel } from '@zuilt/campaigns/model';

/**
 * Campaign card (spec §4.5). Opportunities and the last discovery run (M8) and
 * applications prepared (M9) are counted from real records — never made-up numbers.
 */

const STATUS_STYLE: Record<CampaignView['status'], string> = {
  active: 'bg-emerald-50 text-emerald-800 ring-emerald-200',
  paused: 'bg-amber-50 text-amber-800 ring-amber-200',
  archived: 'bg-slate-100 text-slate-600 ring-slate-200',
};

export function CampaignStatusBadge({ status }: { status: CampaignView['status'] }) {
  return (
    <span
      className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-xs font-medium ring-1 ring-inset ${STATUS_STYLE[status]}`}
    >
      <span aria-hidden className="h-1.5 w-1.5 rounded-full bg-current" />
      {optionLabel(status)}
    </span>
  );
}

function Stat({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="min-w-0 rounded-xl bg-surface px-3 py-2.5">
      <dt className="text-[11px] font-medium uppercase tracking-wide text-subtle">{label}</dt>
      <dd className="mt-0.5 truncate text-sm font-medium text-ink" title={hint ?? value}>
        {value}
      </dd>
    </div>
  );
}

export function targetLine(c: CampaignView): string {
  return [
    c.targetLocation,
    c.workArrangements.map(optionLabel).join(' / ') || null,
    c.employmentTypes.map(optionLabel).join(', ') || null,
  ]
    .filter(Boolean)
    .join(' · ');
}

export function CampaignCard({ campaign: c }: { campaign: CampaignView }) {
  return (
    <li className="group relative flex flex-col gap-4 rounded-card border border-line bg-white p-5 shadow-card transition hover:border-brand-200 hover:shadow-raised">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <Link
            href={`/app/campaigns/${c.id}` as Route}
            className="text-base font-semibold text-ink after:absolute after:inset-0 after:rounded-card group-hover:text-brand"
          >
            {c.name}
          </Link>
          <p className="mt-0.5 text-sm text-ink/80">{c.targetRole}</p>
          <p className="text-xs text-muted">{targetLine(c) || 'Any location'}</p>
        </div>
        <CampaignStatusBadge status={c.status} />
      </div>
      <dl className="grid grid-cols-2 gap-2 sm:grid-cols-3">
        <Stat label="Selected CV" value={c.primaryCv ? c.primaryCv.title : 'None selected'} />
        <Stat
          label="Opportunities"
          value={
            c.progress.opportunitiesDiscovered === null
              ? 'Not tracked yet'
              : String(c.progress.opportunitiesDiscovered)
          }
        />
        <Stat
          label="Applications prepared"
          value={
            c.progress.applicationsPrepared === null
              ? 'Not tracked yet'
              : String(c.progress.applicationsPrepared)
          }
        />
        <Stat
          label="Last discovery run"
          value={
            c.progress.lastExecutionAt
              ? new Date(c.progress.lastExecutionAt).toLocaleString(undefined, {
                  dateStyle: 'medium',
                  timeStyle: 'short',
                })
              : 'None yet'
          }
        />
        <Stat label="Automation" value={AUTOMATION_MODE_COPY[c.automation.mode].label} />
      </dl>
    </li>
  );
}
