import type { Route } from 'next';
import Link from 'next/link';
import type { CampaignView } from '@zuilt/campaigns';
import { AUTOMATION_MODE_COPY, optionLabel } from '@zuilt/campaigns/model';

/**
 * Campaign card (spec §4.5). Opportunities and the last discovery run are real (M8);
 * applications (M9) are shown as "not tracked yet" — never as a made-up number.
 */

const STATUS_STYLE: Record<CampaignView['status'], string> = {
  active: 'bg-emerald-50 text-emerald-800',
  paused: 'bg-amber-50 text-amber-800',
  archived: 'bg-slate-100 text-slate-600',
};

export function CampaignStatusBadge({ status }: { status: CampaignView['status'] }) {
  return (
    <span className={`rounded-full px-2.5 py-0.5 text-xs font-medium ${STATUS_STYLE[status]}`}>
      {optionLabel(status)}
    </span>
  );
}

function Stat({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div>
      <dt className="text-xs text-muted">{label}</dt>
      <dd className="text-sm font-medium" title={hint}>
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
    <li className="flex flex-col gap-3 rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <Link
            href={`/app/campaigns/${c.id}` as Route}
            className="text-base font-semibold hover:text-brand"
          >
            {c.name}
          </Link>
          <p className="mt-0.5 text-sm">{c.targetRole}</p>
          <p className="text-xs text-muted">{targetLine(c) || 'Any location'}</p>
        </div>
        <CampaignStatusBadge status={c.status} />
      </div>
      <dl className="grid grid-cols-2 gap-3 sm:grid-cols-3">
        <Stat label="Selected CV" value={c.primaryCv ? c.primaryCv.title : 'None selected'} />
        <Stat
          label="Opportunities"
          value={
            c.progress.opportunitiesDiscovered === null
              ? 'Not tracked yet'
              : String(c.progress.opportunitiesDiscovered)
          }
        />
        <Stat label="Applications prepared" value="Not tracked yet" hint="Arrives in M9" />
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
