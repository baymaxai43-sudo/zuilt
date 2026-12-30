'use client';

import { useState, type FormEvent } from 'react';
import type { OutreachSettings } from '@zuilt/agent';
import { api, firstError } from '@/lib/client/api';
import { Alert, Button } from './ui';

/**
 * Settings → Emails: the guardrails on what ZUILT sends from the member's Gmail. The daily
 * limit is the workspace owner's to change (1–100, default 20); the rest always applies.
 */
export const EMAIL_GUARDRAILS = [
  'One email per company, and never the same person twice.',
  'Every email ends with an opt-out line.',
  'Every email is recorded in the workspace’s audit log.',
] as const;

export function OutreachSettingsForm({
  workspaceId,
  initial,
}: {
  workspaceId: string;
  initial: OutreachSettings;
}) {
  const [settings, setSettings] = useState(initial);
  const [cap, setCap] = useState(String(initial.dailyEmailCap));
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);
  const [switching, setSwitching] = useState(false);
  const base = `/api/workspaces/${workspaceId}/outreach-settings`;

  async function setManual(on: boolean) {
    setSwitching(true);
    setSaved(false);
    const res = await api<{ settings: OutreachSettings }>(base, {
      method: 'PATCH',
      body: { manualApproval: on },
    });
    setSwitching(false);
    if (!res.ok) return setError(firstError(res) ?? res.error.message);
    setError(null);
    setSettings(res.data.settings);
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const value = Number(cap);
    setBusy(true);
    setSaved(false);
    const res = await api<{ settings: OutreachSettings }>(base, {
      method: 'PATCH',
      body: { dailyEmailCap: Number.isFinite(value) ? Math.trunc(value) : cap },
    });
    setBusy(false);
    if (!res.ok) return setError(firstError(res) ?? res.error.message);
    setError(null);
    setSettings(res.data.settings);
    setCap(String(res.data.settings.dailyEmailCap));
    setSaved(true);
  }

  return (
    <div className="flex flex-col gap-4">
      <ManualApprovalSwitch
        on={settings.manualApproval}
        canEdit={settings.canEditManualApproval}
        busy={switching}
        onChange={(on) => void setManual(on)}
      />
      <ul className="flex flex-col gap-1.5 border-t border-black/5 pt-4 text-sm text-slate-700">
        {EMAIL_GUARDRAILS.map((g) => (
          <li key={g} className="flex gap-2">
            <span aria-hidden className="text-emerald-600">
              ✓
            </span>
            {g}
          </li>
        ))}
      </ul>
      {settings.canEditCap ? (
        <form onSubmit={save} className="flex flex-wrap items-end gap-3">
          <label className="flex flex-col gap-1 text-sm font-medium text-ink">
            Emails per day
            <input
              name="dailyEmailCap"
              type="number"
              inputMode="numeric"
              min={1}
              max={100}
              value={cap}
              onChange={(e) => setCap(e.target.value)}
              className="w-28 rounded-full border border-black/10 bg-white px-3.5 py-2 text-sm text-ink outline-none focus-visible:ring-2 focus-visible:ring-ink/30"
            />
          </label>
          <Button type="submit" disabled={busy}>
            {busy ? 'Saving…' : 'Save'}
          </Button>
          {saved ? <span className="text-sm text-emerald-700">Saved.</span> : null}
        </form>
      ) : (
        <p className="text-sm text-muted">
          Up to <strong className="font-semibold text-ink">{settings.dailyEmailCap}</strong> emails
          a day. Only the workspace owner can change this.
        </p>
      )}
      {error ? <Alert tone="error">{error}</Alert> : null}
    </div>
  );
}

/** Copy for the Autopilot / manual approval switch (pure; unit-tested). */
export function manualApprovalCopy(on: boolean): { title: string; description: string } {
  return on
    ? {
        title: 'Manual approval is on',
        description:
          'Every email waits in the chat with Approve, Edit and Not now. Nothing is sent until you approve it.',
      }
    : {
        title: 'Autopilot is on',
        description:
          'ZUILT sends the emails it writes from your Gmail without asking, within the limits below. Turn on manual approval to review each one first.',
      };
}

export function ManualApprovalSwitch({
  on,
  canEdit,
  busy,
  onChange,
}: {
  on: boolean;
  canEdit: boolean;
  busy: boolean;
  onChange: (on: boolean) => void;
}) {
  const copy = manualApprovalCopy(on);
  return (
    <div className="flex items-start justify-between gap-4">
      <div className="min-w-0">
        <p className="text-sm font-semibold text-ink">{copy.title}</p>
        <p className="mt-0.5 text-sm text-muted">{copy.description}</p>
        {canEdit ? null : (
          <p className="mt-1 text-xs text-muted">Only owners and admins can change this.</p>
        )}
      </div>
      <button
        type="button"
        role="switch"
        aria-checked={on}
        aria-label="Manual approval"
        disabled={!canEdit || busy}
        onClick={() => onChange(!on)}
        className={
          'relative inline-flex h-7 w-12 shrink-0 items-center rounded-full transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-ink/30 disabled:cursor-not-allowed disabled:opacity-60 ' +
          (on ? 'bg-ink' : 'bg-slate-300')
        }
      >
        <span
          aria-hidden
          className={
            'inline-block h-5 w-5 rounded-full bg-white shadow transition-transform ' +
            (on ? 'translate-x-6' : 'translate-x-1')
          }
        />
      </button>
    </div>
  );
}
