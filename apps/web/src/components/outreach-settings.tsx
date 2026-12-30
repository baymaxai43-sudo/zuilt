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
  const base = `/api/workspaces/${workspaceId}/outreach-settings`;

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
      <ul className="flex flex-col gap-1 text-sm text-slate-700">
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
              className="w-28 rounded-lg border border-line bg-white px-3 py-2 text-sm text-ink outline-none focus-visible:ring-2 focus-visible:ring-brand/40"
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
