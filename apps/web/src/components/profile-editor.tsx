'use client';

import { useRouter } from 'next/navigation';
import { useState, type FormEvent } from 'react';
import type { FactCategory, FactView, PortfolioSourceView } from '@zuilt/identity';
import { api, type ApiFailure } from '@/lib/client/api';
import type { Capabilities } from './cv-library';
import { Alert, Button, Field } from './ui';

/**
 * Professional profile: what ZUILT knows, where each fact came from and how sure it
 * is. AI-extracted facts are suggestions until a person accepts or corrects them.
 */

type FieldSpec = {
  key: string;
  label: string;
  type?: 'text' | 'textarea' | 'select' | 'checkbox' | 'list';
  options?: readonly string[];
  required?: boolean;
};

export const CATEGORY_FORMS: Record<FactCategory, { label: string; fields: FieldSpec[] }> = {
  name: { label: 'Name', fields: [{ key: 'fullName', label: 'Full name', required: true }] },
  headline: { label: 'Headline', fields: [{ key: 'text', label: 'Headline', required: true }] },
  summary: {
    label: 'Summary',
    fields: [{ key: 'text', label: 'Professional summary', type: 'textarea', required: true }],
  },
  contact: {
    label: 'Contact',
    fields: [
      {
        key: 'kind',
        label: 'Type',
        type: 'select',
        options: ['email', 'phone', 'location', 'other'],
        required: true,
      },
      { key: 'value', label: 'Value', required: true },
    ],
  },
  link: {
    label: 'Link',
    fields: [
      {
        key: 'kind',
        label: 'Type',
        type: 'select',
        options: ['github', 'linkedin', 'portfolio', 'website', 'other'],
        required: true,
      },
      { key: 'url', label: 'URL (https://…)', required: true },
    ],
  },
  skill: {
    label: 'Skill',
    fields: [
      { key: 'name', label: 'Skill', required: true },
      { key: 'level', label: 'Level (optional)' },
    ],
  },
  experience: {
    label: 'Experience',
    fields: [
      { key: 'title', label: 'Title', required: true },
      { key: 'organization', label: 'Organisation', required: true },
      { key: 'location', label: 'Location' },
      { key: 'startDate', label: 'Start' },
      { key: 'endDate', label: 'End' },
      { key: 'current', label: 'I work here now', type: 'checkbox' },
      { key: 'description', label: 'Description', type: 'textarea' },
    ],
  },
  education: {
    label: 'Education',
    fields: [
      { key: 'institution', label: 'Institution', required: true },
      { key: 'qualification', label: 'Qualification' },
      { key: 'field', label: 'Field of study' },
      { key: 'startDate', label: 'Start' },
      { key: 'endDate', label: 'End' },
    ],
  },
  certification: {
    label: 'Certification',
    fields: [
      { key: 'name', label: 'Certification', required: true },
      { key: 'issuer', label: 'Issuer' },
      { key: 'date', label: 'Date' },
    ],
  },
  project: {
    label: 'Project',
    fields: [
      { key: 'name', label: 'Project', required: true },
      { key: 'description', label: 'Description', type: 'textarea' },
      { key: 'url', label: 'URL (https://…)' },
      { key: 'technologies', label: 'Technologies (comma separated)', type: 'list' },
    ],
  },
  achievement: {
    label: 'Achievement',
    fields: [{ key: 'text', label: 'Achievement', type: 'textarea', required: true }],
  },
  language: {
    label: 'Language',
    fields: [
      { key: 'name', label: 'Language', required: true },
      { key: 'proficiency', label: 'Proficiency' },
    ],
  },
  experience_level: {
    label: 'Experience level',
    fields: [
      {
        key: 'level',
        label: 'Level',
        type: 'select',
        options: ['student', 'entry', 'junior', 'mid', 'senior', 'lead', 'executive'],
        required: true,
      },
    ],
  },
  career_preference: {
    label: 'Career preference',
    fields: [{ key: 'text', label: 'What you are looking for', type: 'textarea', required: true }],
  },
  employment_preference: {
    label: 'Employment preference',
    fields: [
      {
        key: 'kind',
        label: 'Type',
        type: 'select',
        options: ['employment_type', 'work_mode', 'location', 'salary', 'availability', 'other'],
        required: true,
      },
      { key: 'value', label: 'Preference', required: true },
    ],
  },
};

const SECTIONS: { title: string; categories: FactCategory[] }[] = [
  { title: 'Basics', categories: ['name', 'headline', 'summary', 'experience_level'] },
  { title: 'Contact and links', categories: ['contact', 'link'] },
  { title: 'Skills and languages', categories: ['skill', 'language'] },
  { title: 'Experience', categories: ['experience'] },
  { title: 'Education and certifications', categories: ['education', 'certification'] },
  { title: 'Projects and achievements', categories: ['project', 'achievement'] },
  {
    title: 'Career and employment preferences',
    categories: ['career_preference', 'employment_preference'],
  },
];

const inputClass =
  'rounded-control border border-line-strong bg-white px-3.5 py-2.5 text-sm text-ink shadow-[0_1px_2px_rgb(15_23_42/0.04)] outline-none transition placeholder:text-subtle hover:border-slate-400 focus:border-brand focus:ring-4 focus:ring-brand/15';

function readValue(category: FactCategory, form: FormData): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const f of CATEGORY_FORMS[category].fields) {
    if (f.type === 'checkbox') {
      if (form.get(f.key) === 'on') out[f.key] = true;
      continue;
    }
    const raw = String(form.get(f.key) ?? '').trim();
    if (!raw) continue;
    out[f.key] =
      f.type === 'list'
        ? raw
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean)
        : raw;
  }
  return out;
}

export function firstError(failure: ApiFailure | null): string | null {
  if (!failure) return null;
  const d = failure.error.details;
  if (failure.error.code === 'VALIDATION_ERROR' && Array.isArray(d) && d[0]) {
    const issue = d[0] as { path?: string; message?: string };
    return `${issue.path?.replace(/^value\./, '') ?? 'value'}: ${issue.message ?? 'invalid'}`;
  }
  return failure.error.message;
}

export function FactForm({
  category,
  initial,
  submitLabel,
  onSubmit,
  onCancel,
}: {
  category: FactCategory;
  initial?: Record<string, unknown>;
  submitLabel: string;
  onSubmit: (value: Record<string, unknown>) => Promise<ApiFailure | null>;
  onCancel?: () => void;
}) {
  const [failure, setFailure] = useState<ApiFailure | null>(null);
  const [pending, setPending] = useState(false);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setPending(true);
    const result = await onSubmit(readValue(category, new FormData(event.currentTarget)));
    setPending(false);
    setFailure(result);
  }
  const msg = firstError(failure);
  return (
    <form onSubmit={submit} className="flex flex-col gap-3" noValidate>
      {msg ? <Alert>{msg}</Alert> : null}
      <div className="grid gap-3 sm:grid-cols-2">
        {CATEGORY_FORMS[category].fields.map((f) => {
          const id = `${category}-${f.key}-${initial ? 'edit' : 'new'}`;
          const value = initial?.[f.key];
          if (f.type === 'select') {
            return (
              <div key={f.key} className="flex flex-col gap-1.5">
                <label htmlFor={id} className="text-sm font-medium">
                  {f.label}
                </label>
                <select
                  id={id}
                  name={f.key}
                  defaultValue={String(value ?? f.options![0])}
                  className={inputClass}
                >
                  {f.options!.map((o) => (
                    <option key={o} value={o}>
                      {o.replace(/_/g, ' ')}
                    </option>
                  ))}
                </select>
              </div>
            );
          }
          if (f.type === 'checkbox') {
            return (
              <label key={f.key} className="flex items-center gap-2 self-end text-sm">
                <input type="checkbox" name={f.key} defaultChecked={value === true} /> {f.label}
              </label>
            );
          }
          if (f.type === 'textarea') {
            return (
              <div key={f.key} className="flex flex-col gap-1.5 sm:col-span-2">
                <label htmlFor={id} className="text-sm font-medium">
                  {f.label}
                </label>
                <textarea
                  id={id}
                  name={f.key}
                  rows={3}
                  defaultValue={String(value ?? '')}
                  className={inputClass}
                />
              </div>
            );
          }
          return (
            <Field
              key={f.key}
              id={id}
              name={f.key}
              label={f.label}
              required={f.required}
              defaultValue={Array.isArray(value) ? value.join(', ') : String(value ?? '')}
            />
          );
        })}
      </div>
      <div className="flex gap-2">
        <Button type="submit" disabled={pending}>
          {pending ? 'Saving…' : submitLabel}
        </Button>
        {onCancel ? (
          <Button type="button" variant="secondary" onClick={onCancel}>
            Cancel
          </Button>
        ) : null}
      </div>
    </form>
  );
}

export function SourceBadge({ fact }: { fact: FactView }) {
  const status =
    fact.verificationStatus === 'user_provided'
      ? { text: 'Added by you', tone: 'bg-slate-100 text-slate-700' }
      : fact.verificationStatus === 'user_verified'
        ? {
            text: fact.originalValue ? 'Corrected by you' : 'Verified by you',
            tone: 'bg-emerald-50 text-emerald-800',
          }
        : { text: 'Unverified AI suggestion', tone: 'bg-amber-50 text-amber-800' };
  return (
    <span className="flex flex-wrap items-center gap-1.5 text-xs text-muted">
      <span className={`rounded-full px-2 py-0.5 font-medium ${status.tone}`}>{status.text}</span>
      {fact.source !== 'user' ? (
        <span>
          from{' '}
          {fact.source === 'cv'
            ? 'CV'
            : fact.source === 'agent'
              ? 'a conversation with the assistant'
              : 'portfolio'}
          {fact.sourceLabel ? `: ${fact.sourceLabel}` : ''}
        </span>
      ) : null}
      {fact.confidence !== null ? (
        <span>· confidence {Math.round(fact.confidence * 100)}%</span>
      ) : null}
    </span>
  );
}

function FactRow({
  fact,
  workspaceId,
  review,
}: {
  fact: FactView;
  workspaceId: string;
  review?: boolean;
}) {
  const router = useRouter();
  const [editing, setEditing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const base = `/api/workspaces/${workspaceId}/profile/facts/${fact.id}`;
  async function act(fn: () => ReturnType<typeof api>) {
    setError(null);
    const res = await fn();
    if (!res.ok) setError(res.error.message);
    router.refresh();
  }
  return (
    <li className="py-3">
      {editing ? (
        <FactForm
          category={fact.category}
          initial={fact.value}
          submitLabel={review ? 'Save and accept' : 'Save'}
          onCancel={() => setEditing(false)}
          onSubmit={async (value) => {
            const res = await api(base, { method: 'PATCH', body: { value } });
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
              {review ? (
                <span className="text-muted">{CATEGORY_FORMS[fact.category].label}: </span>
              ) : null}
              {fact.label}
            </p>
            {fact.category === 'experience' || fact.category === 'education' ? (
              <p className="text-xs text-muted">
                {[fact.value.startDate, fact.value.current ? 'present' : fact.value.endDate]
                  .filter(Boolean)
                  .join(' – ')}
              </p>
            ) : null}
            <SourceBadge fact={fact} />
            {review && fact.evidence ? (
              <blockquote className="mt-1 border-l-2 border-line pl-2 text-xs italic text-muted">
                “{fact.evidence}”
              </blockquote>
            ) : null}
          </div>
          <div className="flex shrink-0 flex-wrap gap-1">
            {review ? (
              <Button
                variant="secondary"
                onClick={() => act(() => api(`${base}/review`, { body: { decision: 'accept' } }))}
              >
                Accept
              </Button>
            ) : null}
            <Button variant="ghost" onClick={() => setEditing(true)}>
              {review ? 'Correct' : 'Edit'}
            </Button>
            {review ? (
              <Button
                variant="ghost"
                onClick={() => act(() => api(`${base}/review`, { body: { decision: 'reject' } }))}
              >
                Reject
              </Button>
            ) : (
              <Button
                variant="ghost"
                className="text-red-600 hover:text-red-700"
                onClick={() =>
                  window.confirm('Remove this from your profile?') &&
                  act(() => api(base, { method: 'DELETE' }))
                }
              >
                Remove
              </Button>
            )}
          </div>
        </div>
      )}
      {error ? <Alert>{error}</Alert> : null}
    </li>
  );
}

export function ReviewQueue({
  pending,
  workspaceId,
}: {
  pending: FactView[];
  workspaceId: string;
}) {
  if (pending.length === 0) return null;
  return (
    <section className="rounded-2xl border border-amber-200 bg-amber-50/40 p-5 sm:p-6">
      <h2 className="text-base font-semibold tracking-tight text-ink sm:text-lg">
        Review extracted information ({pending.length})
      </h2>
      <p className="mt-1 text-sm text-muted">
        These were extracted by AI and are not treated as verified until you accept or correct them.
        Each shows the exact text it came from.
      </p>
      <ul className="mt-2 divide-y divide-amber-100">
        {pending.map((f) => (
          <FactRow key={f.id} fact={f} workspaceId={workspaceId} review />
        ))}
      </ul>
    </section>
  );
}

export function ProfileSections({
  facts,
  workspaceId,
}: {
  facts: FactView[];
  workspaceId: string;
}) {
  return (
    <div className="flex flex-col gap-4">
      {SECTIONS.map((section) => {
        const items = facts.filter((f) => section.categories.includes(f.category));
        return (
          <section
            key={section.title}
            className="rounded-card border border-line bg-white p-5 shadow-card sm:p-6"
          >
            <h2 className="text-base font-semibold">{section.title}</h2>
            {items.length === 0 ? (
              <p className="mt-2 text-sm text-muted">Nothing here yet.</p>
            ) : (
              <ul className="mt-1 divide-y divide-line">
                {items.map((f) => (
                  <FactRow key={f.id} fact={f} workspaceId={workspaceId} />
                ))}
              </ul>
            )}
          </section>
        );
      })}
    </div>
  );
}

export function AddFactForm({ workspaceId }: { workspaceId: string }) {
  const router = useRouter();
  const [category, setCategory] = useState<FactCategory>('skill');
  const [saved, setSaved] = useState(false);
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-col gap-1.5 sm:max-w-xs">
        <label htmlFor="fact-category" className="text-sm font-medium">
          What do you want to add?
        </label>
        <select
          id="fact-category"
          value={category}
          onChange={(e) => {
            setCategory(e.target.value as FactCategory);
            setSaved(false);
          }}
          className={inputClass}
        >
          {(Object.keys(CATEGORY_FORMS) as FactCategory[]).map((c) => (
            <option key={c} value={c}>
              {CATEGORY_FORMS[c].label}
            </option>
          ))}
        </select>
      </div>
      {saved ? <Alert tone="success">Added to your profile.</Alert> : null}
      <FactForm
        key={category}
        category={category}
        submitLabel="Add"
        onSubmit={async (value) => {
          const res = await api(`/api/workspaces/${workspaceId}/profile/facts`, {
            body: { category, value },
          });
          if (!res.ok) return res;
          setSaved(true);
          router.refresh();
          return null;
        }}
      />
    </div>
  );
}

const PORTFOLIO_ERRORS: Record<string, string> = {
  blocked_by_robots: 'the site does not allow automated reading (robots.txt)',
  robots_unavailable: 'the site’s access rules could not be checked',
  address_not_allowed: 'the address points to a private network',
  redirect_not_allowed: 'the page redirected somewhere that is not allowed',
  dns_failed: 'the domain could not be found',
  page_not_found: 'the page was not found',
  page_empty: 'the page had no readable text',
  fetch_timeout: 'the site took too long',
  fetch_rate_limited: 'the reading service is busy',
};

export function PortfolioPanel({
  sources,
  workspaceId,
  capabilities,
  canAuthorizeReuse,
}: {
  sources: PortfolioSourceView[];
  workspaceId: string;
  capabilities: Capabilities;
  canAuthorizeReuse: boolean;
}) {
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const base = `/api/workspaces/${workspaceId}/portfolio`;

  async function act(key: string, fn: () => Promise<string | null>) {
    setBusy(key);
    setError(null);
    setNotice(null);
    const message = await fn();
    setBusy(null);
    if (message) setError(message);
    router.refresh();
  }

  return (
    <div className="flex flex-col gap-4">
      {!capabilities.portfolioFetch ? (
        <Alert tone="info">
          Portfolio reading is not configured on this deployment, so links are saved but not read.
          Add projects yourself in the profile for now.
        </Alert>
      ) : null}
      {error ? <Alert>{error}</Alert> : null}
      {notice ? <Alert tone="success">{notice}</Alert> : null}
      <form
        className="flex flex-col gap-2 sm:flex-row sm:items-end"
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          const form = e.currentTarget;
          const url = String(new FormData(form).get('url') ?? '');
          void act('add', async () => {
            const res = await api(`${base}/sources`, { body: { url } });
            if (!res.ok) return res.error.message;
            form.reset();
            return null;
          });
        }}
      >
        <div className="flex-1">
          <Field
            id="portfolio-url"
            name="url"
            label="Portfolio or GitHub link"
            placeholder="https://you.dev"
            inputMode="url"
          />
        </div>
        <Button type="submit" disabled={busy !== null}>
          Add link
        </Button>
      </form>
      {sources.length === 0 ? <p className="text-sm text-muted">No portfolio links yet.</p> : null}
      <ul className="flex flex-col gap-3">
        {sources.map((s) => (
          <li key={s.id} className="rounded-xl border border-line p-4">
            <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
              <div className="min-w-0">
                <p className="truncate text-sm font-medium">{s.url}</p>
                <p className="text-xs text-muted">
                  {s.status === 'added' && 'Saved, not read yet'}
                  {s.status === 'fetching' && 'Reading…'}
                  {s.status === 'fetched' && 'Read; AI extraction not configured'}
                  {s.status === 'extracted' && 'Read and extracted'}
                  {(s.status === 'failed' || s.status === 'blocked') &&
                    `Not read: ${PORTFOLIO_ERRORS[s.lastError ?? ''] ?? (s.lastError ?? 'unknown error').replace(/_/g, ' ')}`}
                  {' · '}
                  {s.reuseAuthorized
                    ? 'Reuse in campaigns allowed'
                    : 'Not yet allowed for reuse in campaigns'}
                </p>
              </div>
              <div className="flex flex-wrap gap-1">
                {capabilities.portfolioFetch ? (
                  <Button
                    variant="secondary"
                    disabled={busy !== null}
                    onClick={() =>
                      act(`fetch-${s.id}`, async () => {
                        const res = await api<{ extracted: boolean; suggestions: number }>(
                          `${base}/sources/${s.id}/fetch`,
                          { body: {} },
                        );
                        if (!res.ok) return res.error.message;
                        setNotice(
                          res.data.extracted
                            ? `${res.data.suggestions} suggestion(s) found. Confirm the ones you want to keep.`
                            : 'Page read. AI extraction is not configured, so nothing was extracted.',
                        );
                        return null;
                      })
                    }
                  >
                    {busy === `fetch-${s.id}` ? 'Reading…' : 'Read portfolio'}
                  </Button>
                ) : null}
                {canAuthorizeReuse ? (
                  <Button
                    variant="ghost"
                    disabled={busy !== null}
                    onClick={() =>
                      act(`reuse-${s.id}`, async () => {
                        const res = await api(`${base}/sources/${s.id}/reuse`, {
                          body: { authorized: !s.reuseAuthorized },
                        });
                        return res.ok ? null : res.error.message;
                      })
                    }
                  >
                    {s.reuseAuthorized ? 'Revoke reuse' : 'Allow reuse in campaigns'}
                  </Button>
                ) : null}
                {s.canDelete ? (
                  <Button
                    variant="ghost"
                    className="text-red-600 hover:text-red-700"
                    disabled={busy !== null}
                    onClick={() =>
                      window.confirm(
                        'Remove this link? Unconfirmed suggestions from it are removed too.',
                      ) &&
                      act(`del-${s.id}`, async () => {
                        const res = await api(`${base}/sources/${s.id}`, { method: 'DELETE' });
                        return res.ok ? null : res.error.message;
                      })
                    }
                  >
                    Remove
                  </Button>
                ) : null}
              </div>
            </div>
            {s.projects.length ? (
              <ul className="mt-3 divide-y divide-line border-t border-slate-100">
                {s.projects.map((p) => (
                  <li
                    key={p.id}
                    className="flex flex-col gap-2 py-2 sm:flex-row sm:items-start sm:justify-between"
                  >
                    <div className="min-w-0 text-sm">
                      <p className="font-medium">
                        {p.name}{' '}
                        <span
                          className={`ml-1 rounded-full px-2 py-0.5 text-xs ${p.status === 'confirmed' ? 'bg-emerald-50 text-emerald-800' : 'bg-amber-50 text-amber-800'}`}
                        >
                          {p.status === 'confirmed' ? 'Confirmed' : 'Suggested'}
                        </span>
                      </p>
                      {p.description ? <p className="text-xs text-muted">{p.description}</p> : null}
                      {p.technologies.length ? (
                        <p className="text-xs text-muted">{p.technologies.join(' · ')}</p>
                      ) : null}
                      {p.duplicateOf ? (
                        <p className="text-xs text-amber-700">
                          Looks like a project you already confirmed.
                        </p>
                      ) : null}
                    </div>
                    {p.status === 'suggested' ? (
                      <div className="flex gap-1">
                        <Button
                          variant="secondary"
                          disabled={busy !== null}
                          onClick={() =>
                            act(`p-${p.id}`, async () => {
                              const res = await api(`${base}/projects/${p.id}/review`, {
                                body: { decision: 'confirm' },
                              });
                              return res.ok ? null : res.error.message;
                            })
                          }
                        >
                          Confirm
                        </Button>
                        <Button
                          variant="ghost"
                          disabled={busy !== null}
                          onClick={() =>
                            act(`p-${p.id}`, async () => {
                              const res = await api(`${base}/projects/${p.id}/review`, {
                                body: { decision: 'reject' },
                              });
                              return res.ok ? null : res.error.message;
                            })
                          }
                        >
                          Reject
                        </Button>
                      </div>
                    ) : null}
                  </li>
                ))}
              </ul>
            ) : null}
          </li>
        ))}
      </ul>
    </div>
  );
}
