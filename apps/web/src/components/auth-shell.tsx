import type { ReactNode } from 'react';
import { Badge, Brand, Icon, LogoMark } from './ui';

/**
 * Split layout for sign-in and sign-up: the form on the left, a product panel on the
 * right (hidden on small screens). The panel states only what ZUILT does today and
 * marks what is still coming.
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
    <div className="grid min-h-dvh bg-white lg:grid-cols-[minmax(0,1fr)_minmax(0,1.05fr)]">
      <main className="flex flex-col px-5 py-8 sm:px-10">
        <Brand />
        <div className="mx-auto flex w-full max-w-sm flex-1 flex-col justify-center py-12">
          <Badge tone="brand" dot className="self-start">
            Early access · now launching
          </Badge>
          <h1 className="mt-4 text-3xl font-bold tracking-tight text-ink">{title}</h1>
          {description ? (
            <p className="mt-2 text-sm leading-relaxed text-muted">{description}</p>
          ) : null}
          <div className="mt-8 flex flex-col gap-4">{children}</div>
        </div>
        <p className="text-xs text-subtle">
          Your data stays private to your workspace. Nothing is sent without your say-so.
        </p>
      </main>
      <aside className="relative hidden overflow-hidden bg-ink lg:block" aria-hidden>
        <div className="absolute inset-0 bg-[radial-gradient(60%_50%_at_70%_20%,rgb(98_98_241/0.55),transparent),radial-gradient(50%_40%_at_20%_90%,rgb(14_165_164/0.35),transparent)]" />
        <div className="bg-grid-light absolute inset-0 [mask-image:radial-gradient(70%_70%_at_50%_40%,black,transparent)]" />
        <div className="relative flex h-full flex-col justify-center px-14 py-16 text-white">
          <LogoMark className="h-11 w-11" />
          <p className="mt-8 max-w-md text-3xl font-semibold leading-tight tracking-tight">
            Your career, run like a campaign. With an agent that asks before it acts.
          </p>
          <ul className="mt-10 flex max-w-md flex-col gap-4 text-sm text-slate-300">
            {[
              ['agent', 'A central agent that knows your verified profile'],
              ['campaign', 'Campaigns for every goal, each with its own CVs and rules'],
              ['search', 'Opportunity discovery, de-duplicated and ranked for you'],
              ['shield', 'Approval control: you decide what happens on your behalf'],
            ].map(([icon, text]) => (
              <li key={text} className="flex items-center gap-3">
                <span className="grid h-8 w-8 shrink-0 place-items-center rounded-lg bg-white/10 ring-1 ring-white/15">
                  <Icon name={icon as 'agent'} className="h-4 w-4 text-white" />
                </span>
                {text}
              </li>
            ))}
          </ul>
        </div>
      </aside>
    </div>
  );
}
