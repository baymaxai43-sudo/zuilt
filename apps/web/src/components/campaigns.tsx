'use client';

import type { Route } from 'next';
import { useRouter } from 'next/navigation';
import { useState, type FormEvent, type ReactNode } from 'react';
import {
  AUTOMATION_MODE_COPY,
  AUTOMATION_MODES,
  CAMPAIGN_EXPERIENCE_LEVELS,
  CONTEXT_KINDS,
  DISCOVERY_FREQUENCIES,
  EMPLOYMENT_TYPES,
  EXTERNAL_ACTION_TYPES,
  optionLabel,
  SALARY_PERIODS,
  WORK_ARRANGEMENTS,
  type AutomationMode,
  type ContextKind,
  type ExternalActionType,
} from '@zuilt/campaigns/model';
import type { CampaignContextView, CampaignView } from '@zuilt/campaigns';
import type { FactCategory, FactView } from '@zuilt/identity';
import { api, fieldError, type ApiFailure } from '@/lib/client/api';
import { CATEGORY_FORMS, FactForm, firstError, SourceBadge } from './profile-editor';
import { Alert, Button, Field } from './ui';

/**
 * Campaign interface (spec §3.4, §4.5): create and edit a campaign's target and
 * preferences, choose its CVs, set how much it may do without asking, keep its own
 * context, and move it through its lifecycle. The API and database re-check every
 * permission; these forms carry no authority.
 */

const inputClass =
  'rounded-control border border-line-strong bg-white px-3.5 py-2.5 text-sm text-ink shadow-[0_1px_2px_rgb(15_23_42/0.04)] outline-none transition placeholder:text-subtle hover:border-slate-400 focus:border-brand focus:ring-4 focus:ring-brand/15';

const ACTION_LABELS: Record<ExternalActionType, string> = {
  send_email: 'Send emails',
  submit_application: 'Submit applications',
  send_message: 'Send messages',
  send_followup: 'Send follow-ups',
};

const list = (form: FormData, key: string) =>
  String(form.get(key) ?? '')
    .split(/[,\n]/)
    .map((s) => s.trim())
    .filter(Boolean);
const text = (form: FormData, key: string) => String(form.get(key) ?? '').trim();
const checked = (form: FormData, key: string) => form.getAll(key).map(String);
const intOrNull = (raw: string) => (raw === '' ? null : Number(raw));

function Section({ title, hint, children }: { title: string; hint?: string; children: ReactNode }) {
  return (
    <fieldset className="flex flex-col gap-3 border-t border-slate-100 pt-4 first:border-0 first:pt-0">
      <legend className="text-sm font-semibold">{title}</legend>
      {hint ? <p className="-mt-2 text-xs text-muted">{hint}</p> : null}
      {children}
    </fieldset>
  );
}

function TextArea({
  id,
  label,
  defaultValue,
  hint,
  error,
  rows = 2,
}: {
  id: string;
  label: string;
  defaultValue?: string;
  hint?: string;
  error?: string | undefined;
  rows?: number;
}) {
  return (
    <div className="flex flex-col gap-1.5">
      <label htmlFor={id} className="text-sm font-medium">
        {label}
      </label>
      <textarea
        id={id}
        name={id}
        rows={rows}
        defaultValue={defaultValue}
        aria-invalid={error ? true : undefined}
        className={inputClass}
      />
      {error ? <p className="text-sm text-red-600">{error}</p> : null}
      {hint && !error ? <p className="text-xs text-muted">{hint}</p> : null}
    </div>
  );
}

function Checkboxes<T extends string>({
  name,
  options,
  selected,
  label = optionLabel,
}: {
  name: string;
  options: readonly T[];
  selected: readonly string[];
  label?: (v: T) => string;
}) {
  return (
    <div className="flex flex-wrap gap-x-4 gap-y-2">
      {options.map((o) => (
        <label key={o} className="flex items-center gap-2 text-sm">
          <input type="checkbox" name={name} value={o} defaultChecked={selected.includes(o)} />
          {label(o)}
        </label>
      ))}
    </div>
  );
}

function Select({
  id,
  label,
  options,
  defaultValue,
  empty,
}: {
  id: string;
  label: string;
  options: readonly string[];
  defaultValue: string;
  empty?: string;
}) {
  return (
    <div className="flex flex-col gap-1.5">
      <label htmlFor={id} className="text-sm font-medium">
        {label}
      </label>
      <select id={id} name={id} defaultValue={defaultValue} className={inputClass}>
        {empty ? <option value="">{empty}</option> : null}
        {options.map((o) => (
          <option key={o} value={o}>
            {optionLabel(o)}
          </option>
        ))}
      </select>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Automation
// ---------------------------------------------------------------------------

type AutomationValue = {
  mode: AutomationMode;
  dailyCap: number | null;
  allowedActions: string[];
  allowedDestinations: string[];
};

/** Mode picker with plain-language consequences. Members can only choose "ask first". */
function AutomationFields({
  initial,
  canEnable,
  failure,
}: {
  initial: AutomationValue;
  canEnable: boolean;
  failure: ApiFailure | null;
}) {
  const [mode, setMode] = useState<AutomationMode>(initial.mode);
  const err = (k: string) => fieldError(failure, k) ?? fieldError(failure, `automation.${k}`);
  return (
    <div className="flex flex-col gap-3">
      {AUTOMATION_MODES.map((m) => {
        const disabled = m !== 'approval_required' && !canEnable;
        return (
          <label
            key={m}
            className={`flex gap-3 rounded-xl border p-3 text-sm ${
              mode === m ? 'border-brand bg-brand-50/40' : 'border-line'
            } ${disabled ? 'opacity-60' : ''}`}
          >
            <input
              type="radio"
              name="automationMode"
              value={m}
              checked={mode === m}
              disabled={disabled}
              onChange={() => setMode(m)}
              className="mt-1"
            />
            <span>
              <span className="font-semibold">
                {AUTOMATION_MODE_COPY[m].label}
                {m === 'approval_required' ? ' (default)' : ''}
              </span>
              <span className="mt-0.5 block text-muted">{AUTOMATION_MODE_COPY[m].description}</span>
              {disabled ? (
                <span className="mt-1 block text-xs text-muted">
                  Only workspace owners and admins can choose this.
                </span>
              ) : null}
            </span>
          </label>
        );
      })}
      {mode === 'full' ? (
        <Alert tone="error">
          Autopilot grants approvals automatically: ZUILT will contact employers and submit
          applications as you, without showing you each one first. Sent emails and submitted
          applications cannot be taken back. Every automatic approval is written to the audit log,
          and you can switch back to asking first at any time.
        </Alert>
      ) : null}
      {mode === 'limited' ? (
        <div className="flex flex-col gap-3 rounded-xl border border-line p-3">
          <p className="text-sm font-medium">ZUILT may do this without asking:</p>
          <Checkboxes
            name="automationActions"
            options={EXTERNAL_ACTION_TYPES}
            selected={initial.allowedActions}
            label={(a) => ACTION_LABELS[a]}
          />
          {err('allowedActions') ? (
            <p className="text-sm text-red-600">{err('allowedActions')}</p>
          ) : null}
          <Field
            id="automationDailyCap"
            name="automationDailyCap"
            label="Daily cap (actions per day)"
            type="number"
            min={1}
            max={100}
            defaultValue={initial.dailyCap ?? ''}
            error={err('dailyCap')}
          />
          <TextArea
            id="automationDestinations"
            label="Allowed destinations (optional)"
            defaultValue={initial.allowedDestinations.join(', ')}
            hint="Domains such as greenhouse.io or acme.com, separated by commas. Subdomains are included. Leave empty to allow any destination within your daily cap."
            error={err('allowedDestinations')}
          />
        </div>
      ) : null}
      <p className="text-xs text-muted">
        Preparing drafts never needs approval. Until the approvals and execution milestones ship,
        ZUILT does not send or submit anything; this setting is recorded so it applies from then.
      </p>
    </div>
  );
}

function readAutomation(form: FormData): AutomationValue {
  const mode = (text(form, 'automationMode') || 'approval_required') as AutomationMode;
  return mode === 'limited'
    ? {
        mode,
        dailyCap: intOrNull(text(form, 'automationDailyCap')),
        allowedActions: checked(form, 'automationActions'),
        allowedDestinations: list(form, 'automationDestinations'),
      }
    : { mode, dailyCap: null, allowedActions: [], allowedDestinations: [] };
}

const sameAutomation = (a: AutomationValue, b: AutomationValue) =>
  JSON.stringify([a.mode, a.dailyCap, a.allowedActions, a.allowedDestinations]) ===
  JSON.stringify([b.mode, b.dailyCap, b.allowedActions, b.allowedDestinations]);

// ---------------------------------------------------------------------------
// Create / edit form
// ---------------------------------------------------------------------------

function readCampaign(form: FormData) {
  const min = intOrNull(text(form, 'salaryMin'));
  const max = intOrNull(text(form, 'salaryMax'));
  const currency = text(form, 'salaryCurrency');
  return {
    name: text(form, 'name'),
    targetRole: text(form, 'targetRole'),
    targetIndustry: text(form, 'targetIndustry'),
    targetLocation: text(form, 'targetLocation'),
    workArrangements: checked(form, 'workArrangements'),
    employmentTypes: checked(form, 'employmentTypes'),
    experienceLevel: text(form, 'experienceLevel') || null,
    salary:
      min === null && max === null && !currency
        ? null
        : { min, max, currency, period: text(form, 'salaryPeriod') || 'year' },
    targetCompanies: list(form, 'targetCompanies'),
    excludedCompanies: list(form, 'excludedCompanies'),
    excludedIndustries: list(form, 'excludedIndustries'),
    requiredSkills: list(form, 'requiredSkills'),
    preferredSkills: list(form, 'preferredSkills'),
    instructions: text(form, 'instructions'),
    discoveryFrequency: text(form, 'discoveryFrequency') || 'manual',
  };
}

const DEFAULT_AUTOMATION: AutomationValue = {
  mode: 'approval_required',
  dailyCap: null,
  allowedActions: [],
  allowedDestinations: [],
};

export function CampaignForm({
  workspaceId,
  campaign,
  canEnableAutomation,
}: {
  workspaceId: string;
  campaign?: CampaignView;
  canEnableAutomation: boolean;
}) {
  const router = useRouter();
  const [failure, setFailure] = useState<ApiFailure | null>(null);
  const [pending, setPending] = useState(false);
  const [saved, setSaved] = useState(false);
  const c = campaign;
  const base = `/api/workspaces/${workspaceId}/campaigns`;
  const initialAutomation: AutomationValue = c ? c.automation : DEFAULT_AUTOMATION;

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setPending(true);
    setSaved(false);
    const form = new FormData(event.currentTarget);
    const fields = readCampaign(form);
    const automation = readAutomation(form);
    if (!c) {
      const res = await api<{ campaign: CampaignView }>(base, { body: { ...fields, automation } });
      setPending(false);
      if (!res.ok) return setFailure(res);
      router.push(`/app/campaigns/${res.data.campaign.id}` as Route);
      return;
    }
    const res = await api(`${base}/${c.id}`, { method: 'PATCH', body: fields });
    if (!res.ok) {
      setPending(false);
      return setFailure(res);
    }
    if (!sameAutomation(automation, initialAutomation)) {
      const auto = await api(`${base}/${c.id}/automation`, { method: 'PUT', body: automation });
      if (!auto.ok) {
        setPending(false);
        router.refresh();
        return setFailure(auto);
      }
    }
    setPending(false);
    setFailure(null);
    setSaved(true);
    router.refresh();
  }

  const err = (k: string) => fieldError(failure, k);
  const generic =
    failure && failure.error.code !== 'VALIDATION_ERROR'
      ? failure.error.message
      : failure && !Array.isArray(failure.error.details)
        ? failure.error.message
        : failure
          ? 'Check the highlighted fields.'
          : null;

  return (
    <form onSubmit={submit} className="flex flex-col gap-5" noValidate>
      {generic ? <Alert>{generic}</Alert> : null}
      {saved ? <Alert tone="success">Campaign saved.</Alert> : null}
      <Section title="Target" hint="Every campaign aims at one clear target role.">
        <div className="grid gap-3 sm:grid-cols-2">
          <Field
            id="name"
            name="name"
            label="Campaign name"
            required
            maxLength={120}
            defaultValue={c?.name ?? ''}
            placeholder="Frontend Developer — Remote — UK"
            error={err('name')}
          />
          <Field
            id="targetRole"
            name="targetRole"
            label="Target role"
            required
            maxLength={120}
            defaultValue={c?.targetRole ?? ''}
            error={err('targetRole')}
          />
          <Field
            id="targetLocation"
            name="targetLocation"
            label="Target location"
            maxLength={200}
            defaultValue={c?.targetLocation ?? ''}
            error={err('targetLocation')}
          />
          <Field
            id="targetIndustry"
            name="targetIndustry"
            label="Target industry"
            maxLength={120}
            defaultValue={c?.targetIndustry ?? ''}
            error={err('targetIndustry')}
          />
        </div>
        <p className="text-sm font-medium">Work arrangement</p>
        <Checkboxes
          name="workArrangements"
          options={WORK_ARRANGEMENTS}
          selected={c?.workArrangements ?? []}
        />
        <p className="text-sm font-medium">Employment type</p>
        <Checkboxes
          name="employmentTypes"
          options={EMPLOYMENT_TYPES}
          selected={c?.employmentTypes ?? []}
        />
        <div className="grid gap-3 sm:max-w-xs">
          <Select
            id="experienceLevel"
            label="Experience level"
            options={CAMPAIGN_EXPERIENCE_LEVELS}
            defaultValue={c?.experienceLevel ?? ''}
            empty="No preference"
          />
        </div>
      </Section>

      <Section title="Salary expectations" hint="Optional. Whole numbers, with a currency code.">
        <div className="grid gap-3 sm:grid-cols-4">
          <Field
            id="salaryMin"
            name="salaryMin"
            label="Minimum"
            type="number"
            min={0}
            defaultValue={c?.salary?.min ?? ''}
            error={err('salary.min')}
          />
          <Field
            id="salaryMax"
            name="salaryMax"
            label="Maximum"
            type="number"
            min={0}
            defaultValue={c?.salary?.max ?? ''}
            error={err('salary.max')}
          />
          <Field
            id="salaryCurrency"
            name="salaryCurrency"
            label="Currency"
            maxLength={3}
            placeholder="GBP"
            defaultValue={c?.salary?.currency ?? ''}
            error={err('salary.currency')}
          />
          <Select
            id="salaryPeriod"
            label="Per"
            options={SALARY_PERIODS}
            defaultValue={c?.salary?.period ?? 'year'}
          />
        </div>
      </Section>

      <Section title="Companies and skills" hint="Separate items with commas.">
        <div className="grid gap-3 sm:grid-cols-2">
          <TextArea
            id="targetCompanies"
            label="Target companies"
            defaultValue={c?.targetCompanies.join(', ')}
            error={err('targetCompanies')}
          />
          <TextArea
            id="excludedCompanies"
            label="Excluded companies"
            defaultValue={c?.excludedCompanies.join(', ')}
            error={err('excludedCompanies')}
          />
          <TextArea
            id="excludedIndustries"
            label="Excluded industries"
            defaultValue={c?.excludedIndustries.join(', ')}
            error={err('excludedIndustries')}
          />
          <TextArea
            id="requiredSkills"
            label="Required skills"
            defaultValue={c?.requiredSkills.join(', ')}
            error={err('requiredSkills')}
          />
          <TextArea
            id="preferredSkills"
            label="Preferred skills"
            defaultValue={c?.preferredSkills.join(', ')}
            error={err('preferredSkills')}
          />
        </div>
        <TextArea
          id="instructions"
          label="Additional instructions"
          rows={4}
          defaultValue={c?.instructions ?? ''}
          error={err('instructions')}
        />
      </Section>

      <Section title="Execution settings">
        <div className="grid gap-3 sm:max-w-xs">
          <Select
            id="discoveryFrequency"
            label="Look for opportunities"
            options={DISCOVERY_FREQUENCIES}
            defaultValue={c?.executionSettings.discoveryFrequency ?? 'manual'}
          />
        </div>
        <p className="text-xs text-muted">
          Saved for later: scheduled discovery is not available yet. Use “Find opportunities” on the
          campaign to search now.
        </p>
      </Section>

      <Section
        title="Automation"
        hint="How much ZUILT may do for this campaign without asking you."
      >
        <AutomationFields
          initial={initialAutomation}
          canEnable={canEnableAutomation}
          failure={failure}
        />
      </Section>

      <div>
        <Button type="submit" disabled={pending}>
          {pending ? 'Saving…' : c ? 'Save changes' : 'Create campaign'}
        </Button>
      </div>
    </form>
  );
}

// ---------------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------------

export function CampaignLifecycle({
  workspaceId,
  campaign,
}: {
  workspaceId: string;
  campaign: CampaignView;
}) {
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmName, setConfirmName] = useState('');
  const base = `/api/workspaces/${workspaceId}/campaigns/${campaign.id}`;
  const p = campaign.permissions;

  async function status(action: 'pause' | 'resume' | 'archive' | 'restore') {
    setBusy(true);
    setError(null);
    const res = await api(`${base}/status`, { body: { action } });
    setBusy(false);
    if (!res.ok) setError(res.error.message);
    router.refresh();
  }

  async function remove(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    const res = await api(base, { method: 'DELETE', body: { confirmName } });
    setBusy(false);
    if (!res.ok) return setError(res.error.message);
    router.push('/app/campaigns' as Route);
    router.refresh();
  }

  return (
    <div className="flex flex-col gap-4">
      {error ? <Alert>{error}</Alert> : null}
      <div className="flex flex-wrap gap-2">
        {p.canPause ? (
          <Button variant="secondary" disabled={busy} onClick={() => status('pause')}>
            Pause
          </Button>
        ) : null}
        {p.canResume ? (
          <Button disabled={busy} onClick={() => status('resume')}>
            Resume
          </Button>
        ) : null}
        {p.canArchive ? (
          <Button
            variant="secondary"
            disabled={busy}
            onClick={() =>
              window.confirm('Archive this campaign? It becomes read-only until restored.') &&
              status('archive')
            }
          >
            Archive
          </Button>
        ) : null}
        {p.canRestore ? (
          <Button variant="secondary" disabled={busy} onClick={() => status('restore')}>
            Restore (as paused)
          </Button>
        ) : null}
      </div>
      {p.deleteBlockedReason === 'campaign_active' ? (
        <p className="text-sm text-muted">
          To delete this campaign, pause or archive it first so nothing is working on it.
        </p>
      ) : null}
      {p.canDelete ? (
        <form onSubmit={remove} className="flex flex-col gap-2 sm:max-w-md">
          <Field
            id="confirmDelete"
            label={`Type “${campaign.name}” to delete it permanently`}
            value={confirmName}
            onChange={(e) => setConfirmName(e.target.value)}
            hint="Its context, campaign facts and CV selection are deleted too. CVs stay in the library."
          />
          <div>
            <Button type="submit" variant="danger" disabled={busy || confirmName !== campaign.name}>
              Delete campaign
            </Button>
          </div>
        </form>
      ) : null}
    </div>
  );
}

// ---------------------------------------------------------------------------
// CV selection
// ---------------------------------------------------------------------------

export interface SelectableCv {
  id: string;
  title: string;
  ready: boolean;
  versionLabel: string | null;
}

export function CampaignCvPicker({
  workspaceId,
  campaign,
  cvs,
}: {
  workspaceId: string;
  campaign: CampaignView;
  cvs: SelectableCv[];
}) {
  const router = useRouter();
  const [selected, setSelected] = useState<string[]>(campaign.cvs.map((c) => c.cvId));
  const [primary, setPrimary] = useState<string | null>(campaign.primaryCv?.cvId ?? null);
  const [message, setMessage] = useState<{ tone: 'error' | 'success'; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const editable = campaign.permissions.canEdit;

  if (cvs.length === 0) {
    return (
      <p className="text-sm text-muted">
        No CVs in this workspace yet. Upload one in the CV Library, then choose it here.
      </p>
    );
  }

  function toggle(id: string, on: boolean) {
    const next = on ? [...selected, id] : selected.filter((x) => x !== id);
    setSelected(next);
    if (!next.includes(primary ?? '')) setPrimary(next[0] ?? null);
    else if (on && !primary) setPrimary(id);
  }

  async function save() {
    setBusy(true);
    const res = await api(`/api/workspaces/${workspaceId}/campaigns/${campaign.id}/cvs`, {
      method: 'PUT',
      body: { cvIds: selected, primaryCvId: selected.length ? primary : null },
    });
    setBusy(false);
    setMessage(
      res.ok
        ? { tone: 'success', text: 'CV selection saved.' }
        : { tone: 'error', text: firstError(res) ?? res.error.message },
    );
    router.refresh();
  }

  return (
    <div className="flex flex-col gap-3">
      {message ? <Alert tone={message.tone}>{message.text}</Alert> : null}
      <ul className="divide-y divide-line">
        {cvs.map((cv) => {
          const on = selected.includes(cv.id);
          return (
            <li key={cv.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
              <label className="flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={on}
                  disabled={!editable || (!cv.ready && !on) || (!on && selected.length >= 5)}
                  onChange={(e) => toggle(cv.id, e.target.checked)}
                />
                <span className="font-medium">{cv.title}</span>
                <span className="text-xs text-muted">
                  {cv.ready ? cv.versionLabel : 'no uploaded version yet'}
                </span>
              </label>
              {on ? (
                <label className="flex items-center gap-2 text-xs text-muted">
                  <input
                    type="radio"
                    name="primaryCv"
                    checked={primary === cv.id}
                    disabled={!editable}
                    onChange={() => setPrimary(cv.id)}
                  />
                  Primary
                </label>
              ) : null}
            </li>
          );
        })}
      </ul>
      <p className="text-xs text-muted">
        Up to 5 CVs. Campaigns always use each CV’s newest uploaded version.
      </p>
      {editable ? (
        <div>
          <Button variant="secondary" disabled={busy} onClick={save}>
            {busy ? 'Saving…' : 'Save CV selection'}
          </Button>
        </div>
      ) : null}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Campaign context records
// ---------------------------------------------------------------------------

function ContextRow({
  entry,
  base,
  editable,
}: {
  entry: CampaignContextView;
  base: string;
  editable: boolean;
}) {
  const router = useRouter();
  const [editing, setEditing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const res = await api(`${base}/${entry.id}`, {
      method: 'PATCH',
      body: {
        kind: text(form, 'kind'),
        body: text(form, 'body'),
        reviewAfter: text(form, 'reviewAfter') || null,
      },
    });
    if (!res.ok) return setError(firstError(res));
    setEditing(false);
    router.refresh();
  }
  return (
    <li className="py-3">
      {editing ? (
        <form onSubmit={save} className="flex flex-col gap-2">
          {error ? <Alert>{error}</Alert> : null}
          <ContextFields entry={entry} />
          <div className="flex gap-2">
            <Button type="submit">Save</Button>
            <Button type="button" variant="secondary" onClick={() => setEditing(false)}>
              Cancel
            </Button>
          </div>
        </form>
      ) : (
        <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
          <div className="min-w-0">
            <p className="whitespace-pre-line text-sm">{entry.body}</p>
            <p className="mt-1 text-xs text-muted">
              {optionLabel(entry.kind)} ·{' '}
              {entry.source === 'user'
                ? 'Added by you'
                : entry.verificationStatus === 'ai_inferred_unverified'
                  ? 'Unverified suggestion from the assistant — not used until confirmed'
                  : 'Suggested by the assistant, confirmed'}
              {entry.reviewAfter ? ` · review after ${entry.reviewAfter.slice(0, 10)}` : ''}
            </p>
            {entry.evidence ? (
              <p className="mt-1 text-xs text-muted">From your words: “{entry.evidence}”</p>
            ) : null}
            {error ? <Alert>{error}</Alert> : null}
          </div>
          {editable ? (
            <div className="flex shrink-0 gap-1">
              {entry.verificationStatus === 'ai_inferred_unverified' ? (
                <Button
                  variant="secondary"
                  onClick={async () => {
                    const res = await api(`${base}/${entry.id}/confirm`, { body: {} });
                    if (!res.ok) return setError(res.error.message);
                    router.refresh();
                  }}
                >
                  Confirm
                </Button>
              ) : null}
              <Button variant="ghost" onClick={() => setEditing(true)}>
                Edit
              </Button>
              <Button
                variant="ghost"
                className="text-red-600 hover:text-red-700"
                onClick={async () => {
                  if (!window.confirm('Remove this context entry?')) return;
                  const res = await api(`${base}/${entry.id}`, { method: 'DELETE' });
                  if (!res.ok) setError(res.error.message);
                  router.refresh();
                }}
              >
                Remove
              </Button>
            </div>
          ) : null}
        </div>
      )}
    </li>
  );
}

function ContextFields({ entry }: { entry?: CampaignContextView }) {
  const suffix = entry?.id ?? 'new';
  return (
    <div className="grid gap-2 sm:grid-cols-[10rem_1fr_10rem]">
      <div className="flex flex-col gap-1.5">
        <label htmlFor={`kind-${suffix}`} className="text-sm font-medium">
          Type
        </label>
        <select
          id={`kind-${suffix}`}
          name="kind"
          defaultValue={entry?.kind ?? 'note'}
          className={inputClass}
        >
          {CONTEXT_KINDS.map((k: ContextKind) => (
            <option key={k} value={k}>
              {optionLabel(k)}
            </option>
          ))}
        </select>
      </div>
      <div className="flex flex-col gap-1.5">
        <label htmlFor={`body-${suffix}`} className="text-sm font-medium">
          Context
        </label>
        <textarea
          id={`body-${suffix}`}
          name="body"
          rows={2}
          maxLength={4000}
          defaultValue={entry?.body ?? ''}
          className={inputClass}
        />
      </div>
      <div className="flex flex-col gap-1.5">
        <label htmlFor={`review-${suffix}`} className="text-sm font-medium">
          Review after
        </label>
        <input
          id={`review-${suffix}`}
          name="reviewAfter"
          type="date"
          defaultValue={entry?.reviewAfter?.slice(0, 10) ?? ''}
          className={inputClass}
        />
      </div>
    </div>
  );
}

export function CampaignContextPanel({
  workspaceId,
  campaign,
  context,
}: {
  workspaceId: string;
  campaign: CampaignView;
  context: CampaignContextView[];
}) {
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const base = `/api/workspaces/${workspaceId}/campaigns/${campaign.id}/context`;
  const editable = campaign.permissions.canEdit;
  async function add(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const formEl = event.currentTarget;
    const form = new FormData(formEl);
    const reviewAfter = text(form, 'reviewAfter');
    const res = await api(base, {
      body: {
        kind: text(form, 'kind'),
        body: text(form, 'body'),
        ...(reviewAfter ? { reviewAfter } : {}),
      },
    });
    if (!res.ok) return setError(firstError(res));
    setError(null);
    formEl.reset();
    router.refresh();
  }
  return (
    <div className="flex flex-col gap-3">
      {context.length === 0 ? (
        <p className="text-sm text-muted">No context saved for this campaign yet.</p>
      ) : (
        <ul className="divide-y divide-line">
          {context.map((e) => (
            <ContextRow key={e.id} entry={e} base={base} editable={editable} />
          ))}
        </ul>
      )}
      {editable ? (
        <form onSubmit={add} className="flex flex-col gap-2 border-t border-slate-100 pt-3">
          {error ? <Alert>{error}</Alert> : null}
          <ContextFields />
          <div>
            <Button type="submit" variant="secondary">
              Add context
            </Button>
          </div>
        </form>
      ) : null}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Campaign-scoped facts
// ---------------------------------------------------------------------------

function CampaignFactRow({
  fact,
  base,
  editable,
}: {
  fact: FactView;
  base: string;
  editable: boolean;
}) {
  const router = useRouter();
  const [editing, setEditing] = useState(false);
  const [message, setMessage] = useState<{ tone: 'error' | 'success'; text: string } | null>(null);
  const url = `${base}/${fact.id}`;
  return (
    <li className="py-3">
      {editing ? (
        <FactForm
          category={fact.category}
          initial={fact.value}
          submitLabel="Save"
          onCancel={() => setEditing(false)}
          onSubmit={async (value) => {
            const res = await api(url, { method: 'PATCH', body: { value } });
            if (!res.ok) return res;
            setEditing(false);
            router.refresh();
            return null;
          }}
        />
      ) : (
        <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
          <div className="min-w-0">
            <p className="text-sm font-medium">
              <span className="text-muted">{CATEGORY_FORMS[fact.category].label}: </span>
              {fact.label}
            </p>
            <SourceBadge fact={fact} />
          </div>
          {editable ? (
            <div className="flex shrink-0 flex-wrap gap-1">
              <Button
                variant="ghost"
                onClick={async () => {
                  if (
                    !window.confirm(
                      'Add this to your professional profile? Every campaign in this workspace will then be able to use it.',
                    )
                  )
                    return;
                  const res = await api(`${url}/promote`, { body: {} });
                  setMessage(
                    res.ok
                      ? { tone: 'success', text: 'Added to your professional profile.' }
                      : { tone: 'error', text: res.error.message },
                  );
                  router.refresh();
                }}
              >
                Add to profile
              </Button>
              <Button variant="ghost" onClick={() => setEditing(true)}>
                Edit
              </Button>
              <Button
                variant="ghost"
                className="text-red-600 hover:text-red-700"
                onClick={async () => {
                  if (!window.confirm('Remove this from the campaign?')) return;
                  const res = await api(url, { method: 'DELETE' });
                  if (!res.ok) setMessage({ tone: 'error', text: res.error.message });
                  router.refresh();
                }}
              >
                Remove
              </Button>
            </div>
          ) : null}
        </div>
      )}
      {message ? <Alert tone={message.tone}>{message.text}</Alert> : null}
    </li>
  );
}

export function CampaignFactsPanel({
  workspaceId,
  campaign,
  facts,
}: {
  workspaceId: string;
  campaign: CampaignView;
  facts: FactView[];
}) {
  const router = useRouter();
  const [category, setCategory] = useState<FactCategory>('skill');
  const base = `/api/workspaces/${workspaceId}/campaigns/${campaign.id}/facts`;
  const editable = campaign.permissions.canEdit;
  return (
    <div className="flex flex-col gap-3">
      {facts.length === 0 ? (
        <p className="text-sm text-muted">No campaign-only information yet.</p>
      ) : (
        <ul className="divide-y divide-line">
          {facts.map((f) => (
            <CampaignFactRow key={f.id} fact={f} base={base} editable={editable} />
          ))}
        </ul>
      )}
      {editable ? (
        <div className="flex flex-col gap-3 border-t border-slate-100 pt-3">
          <div className="flex flex-col gap-1.5 sm:max-w-xs">
            <label htmlFor="campaign-fact-category" className="text-sm font-medium">
              Add campaign-only information
            </label>
            <select
              id="campaign-fact-category"
              value={category}
              onChange={(e) => setCategory(e.target.value as FactCategory)}
              className={inputClass}
            >
              {(Object.keys(CATEGORY_FORMS) as FactCategory[]).map((c) => (
                <option key={c} value={c}>
                  {CATEGORY_FORMS[c].label}
                </option>
              ))}
            </select>
          </div>
          <FactForm
            key={category}
            category={category}
            submitLabel="Add to campaign"
            onSubmit={async (value) => {
              const res = await api(base, { body: { category, value } });
              if (!res.ok) return res;
              router.refresh();
              return null;
            }}
          />
        </div>
      ) : null}
    </div>
  );
}
