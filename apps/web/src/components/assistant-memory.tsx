'use client';

import { useState, type FormEvent } from 'react';
import {
  MEMORY_BODY_MAX,
  MEMORY_KIND_COPY,
  MEMORY_KINDS,
  type MemoryKind,
} from '@zuilt/agent/model';
import type { MemoryView } from '@zuilt/agent';
import { api, firstError } from '@/lib/client/api';
import { Alert, Badge, Button } from './ui';

const dateFormat = new Intl.DateTimeFormat('en', { dateStyle: 'medium' });

/**
 * Settings → Assistant memory: what this member asked ZUILT to remember in this
 * workspace. Private to them. They can add, forget one, or forget everything; the
 * assistant uses the list in every conversation.
 */
export function AssistantMemorySettings({
  workspaceId,
  initial,
}: {
  workspaceId: string;
  initial: MemoryView[];
}) {
  const [memories, setMemories] = useState(initial);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const base = `/api/workspaces/${workspaceId}/agent/memories`;

  async function reload() {
    const res = await api<{ memories: MemoryView[] }>(base);
    if (res.ok) setMemories(res.data.memories);
  }

  async function add(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    setBusy(true);
    const res = await api(base, {
      body: {
        kind: String(data.get('kind') ?? 'preference'),
        body: String(data.get('body') ?? ''),
      },
    });
    setBusy(false);
    if (!res.ok) return setError(firstError(res) ?? res.error.message);
    setError(null);
    form.reset();
    await reload();
  }

  async function forget(id: string) {
    const res = await api(`${base}/${id}`, { method: 'DELETE' });
    if (!res.ok) return setError(res.error.message);
    await reload();
  }

  async function forgetAll() {
    if (!window.confirm('Forget everything ZUILT remembers about you in this workspace?')) return;
    const res = await api(base, { method: 'DELETE' });
    if (!res.ok) return setError(res.error.message);
    await reload();
  }

  return (
    <div className="flex flex-col gap-4">
      {memories.length === 0 ? (
        <p className="text-sm text-muted">
          Nothing yet. Tell the assistant a preference in chat (“remote roles only”) or add one
          here.
        </p>
      ) : (
        <ul className="divide-y divide-black/5 rounded-2xl bg-white/80 ring-1 ring-black/5" aria-label="Memories">
          {memories.map((m) => (
            <li key={m.id} className="flex flex-wrap items-start gap-3 px-4 py-3 text-sm">
              <Badge tone={m.kind === 'constraint' ? 'warning' : 'neutral'}>
                {MEMORY_KIND_COPY[m.kind]}
              </Badge>
              <div className="min-w-0 flex-1">
                <p className="text-ink">{m.body}</p>
                <p className="mt-0.5 text-xs text-muted">
                  {m.source === 'chat' && m.evidence
                    ? `From chat: “${m.evidence}”`
                    : 'Added in settings'}{' '}
                  · {dateFormat.format(new Date(m.createdAt))}
                </p>
              </div>
              <Button size="sm" variant="ghost" onClick={() => forget(m.id)}>
                Forget
              </Button>
            </li>
          ))}
        </ul>
      )}
      <form onSubmit={add} className="flex flex-col gap-2 sm:flex-row sm:items-end">
        <div className="flex flex-col gap-1">
          <label htmlFor="memory-kind" className="text-xs font-medium text-muted">
            Kind
          </label>
          <select
            id="memory-kind"
            name="kind"
            defaultValue="preference"
            className="h-10 rounded-full border border-black/10 bg-white px-3.5 text-sm text-ink outline-none focus-visible:ring-2 focus-visible:ring-ink/30"
          >
            {MEMORY_KINDS.map((k: MemoryKind) => (
              <option key={k} value={k}>
                {MEMORY_KIND_COPY[k]}
              </option>
            ))}
          </select>
        </div>
        <div className="flex flex-1 flex-col gap-1">
          <label htmlFor="memory-body" className="text-xs font-medium text-muted">
            Something ZUILT should remember
          </label>
          <input
            id="memory-body"
            name="body"
            required
            maxLength={MEMORY_BODY_MAX}
            placeholder="e.g. I won’t relocate outside Lagos"
            className="h-10 rounded-full border border-black/10 bg-white px-3.5 text-sm text-ink outline-none focus-visible:ring-2 focus-visible:ring-ink/30"
          />
        </div>
        <Button type="submit" disabled={busy}>
          Remember
        </Button>
      </form>
      {error ? <Alert>{error}</Alert> : null}
      {memories.length > 0 ? (
        <div>
          <Button size="sm" variant="ghost" className="text-red-600" onClick={forgetAll}>
            Forget everything
          </Button>
        </div>
      ) : null}
    </div>
  );
}
