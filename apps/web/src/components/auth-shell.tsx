import type { ReactNode } from 'react';
import { Badge, Brand, Icon } from './ui';

/**
 * Sign-in and sign-up (Hark-style): the form on one frosted card over the sky backdrop,
 * with a short calm note on what ZUILT does beside it on large screens (under it on small
 * ones). The note states only what ZUILT does today.
 */
export function AuthShell({
  title,
  description,
  children,
}: {
  title: string;
  description?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="flex min-h-dvh flex-col px-4 py-6 sm:px-8 sm:py-8">
      <header className="mx-auto flex w-full max-w-5xl items-center">
        <Brand />
      </header>
      <div className="mx-auto grid w-full max-w-5xl flex-1 items-center gap-10 py-10 lg:grid-cols-[minmax(0,1fr)_minmax(0,26rem)] lg:gap-16">
        <aside className="order-2 hidden lg:order-1 lg:block" aria-hidden>
          <p className="max-w-md text-[2.4rem] font-semibold leading-[1.1] tracking-tight text-ink">
            Tell it the work you want. It finds it and writes to them for you.
          </p>
          <ul className="mt-8 flex max-w-md flex-col gap-3 text-[15px] text-slate-700">
            {(
              [
                ['chat', 'One chat: say what you want in plain words'],
                ['search', 'Jobs, gigs and local businesses that fit your CV'],
                ['mail', 'Tailored emails sent from your own Gmail'],
                ['shield', 'Autopilot or approve each email yourself'],
              ] as const
            ).map(([icon, text]) => (
              <li key={text} className="flex items-center gap-3">
                <span className="grid h-9 w-9 shrink-0 place-items-center rounded-full bg-white/80 shadow-card">
                  <Icon name={icon} className="h-4 w-4 text-ink" />
                </span>
                {text}
              </li>
            ))}
          </ul>
        </aside>
        <main className="glass-strong order-1 mx-auto w-full max-w-md rounded-[2rem] p-6 sm:p-8 lg:order-2">
          <Badge tone="neutral" dot className="bg-white/80">
            Early access
          </Badge>
          <h1 className="mt-4 text-[1.75rem] font-bold tracking-tight text-ink">{title}</h1>
          {description ? (
            <p className="mt-1.5 text-sm leading-relaxed text-muted">{description}</p>
          ) : null}
          <div className="mt-7 flex flex-col gap-4">{children}</div>
        </main>
      </div>
      <p className="mx-auto max-w-5xl text-center text-xs text-slate-700">
        Your data stays private to your workspace. Nothing is sent without your say-so.
      </p>
    </div>
  );
}
