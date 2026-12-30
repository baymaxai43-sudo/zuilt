import Link from 'next/link';
import type { ReactNode } from 'react';
import { Badge, Brand, ButtonLink, Icon, LogoMark, cx, type IconName } from './ui';

/**
 * Public landing page sections. Static and server-rendered (no client JS besides
 * Next's runtime): the FAQ uses <details>, motion is CSS-only and switched off for
 * visitors who prefer reduced motion (globals.css).
 *
 * Honesty rules: the hero visual is an illustration and is labelled as one; features
 * that are not built yet (tailored applications, auto-apply, integrations) are marked
 * "Coming soon". "Early access" means ZUILT is just launching: every CTA goes to the
 * normal sign-up page.
 */

export const SIGN_UP_HREF = '/register' as const;
export const SIGN_IN_HREF = '/login' as const;

const NAV_LINKS = [
  { href: '#how-it-works', label: 'How it works' },
  { href: '#features', label: 'Features' },
  { href: '#trust', label: 'Trust' },
  { href: '#faq', label: 'FAQ' },
];

export function LandingNav() {
  return (
    <header className="sticky top-0 z-40 border-b border-line/70 bg-white/75 backdrop-blur-xl supports-[backdrop-filter]:bg-white/60">
      <div className="mx-auto flex h-16 max-w-6xl items-center justify-between gap-4 px-5 sm:px-8">
        <Brand />
        <nav aria-label="Page sections" className="hidden md:block">
          <ul className="flex items-center gap-1">
            {NAV_LINKS.map((l) => (
              <li key={l.href}>
                <a
                  href={l.href}
                  className="rounded-lg px-3 py-2 text-sm font-medium text-muted transition-colors hover:text-ink"
                >
                  {l.label}
                </a>
              </li>
            ))}
          </ul>
        </nav>
        <div className="flex items-center gap-2">
          <ButtonLink
            href={SIGN_IN_HREF}
            variant="ghost"
            size="sm"
            className="hidden sm:inline-flex"
          >
            Sign in
          </ButtonLink>
          <ButtonLink href={SIGN_UP_HREF} size="sm">
            Get early access
          </ButtonLink>
        </div>
      </div>
    </header>
  );
}

export function Hero() {
  return (
    <section className="relative overflow-hidden" aria-labelledby="hero-title">
      <div
        aria-hidden
        className="absolute inset-0 -z-10 bg-[radial-gradient(55%_45%_at_50%_0%,rgb(98_98_241/0.18),transparent),radial-gradient(35%_35%_at_90%_30%,rgb(14_165_164/0.12),transparent),radial-gradient(35%_35%_at_5%_40%,rgb(124_58_237/0.10),transparent)]"
      />
      <div
        aria-hidden
        className="bg-grid absolute inset-0 -z-10 [mask-image:radial-gradient(60%_55%_at_50%_20%,black,transparent)]"
      />
      <div className="mx-auto grid max-w-6xl items-center gap-14 px-5 pb-20 pt-16 sm:px-8 sm:pt-24 lg:grid-cols-[1.05fr_1fr] lg:gap-10 lg:pb-28">
        <div className="motion-safe:animate-fade-up">
          <Link
            href={SIGN_UP_HREF}
            className="group inline-flex items-center gap-2 rounded-full border border-brand-200 bg-white/80 py-1 pl-1 pr-3 text-[13px] font-medium text-brand-800 shadow-card backdrop-blur"
          >
            <span className="inline-flex items-center gap-1.5 rounded-full bg-brand px-2.5 py-0.5 text-xs font-semibold text-white">
              <span className="h-1.5 w-1.5 rounded-full bg-white motion-safe:animate-pulse-dot" />
              Early access
            </span>
            We&apos;re just launching. Join early
            <Icon
              name="arrow-right"
              className="h-3.5 w-3.5 transition-transform group-hover:translate-x-0.5"
            />
          </Link>
          <h1
            id="hero-title"
            className="mt-6 text-[2.6rem] font-bold leading-[1.05] tracking-[-0.035em] text-ink sm:text-6xl lg:text-display"
          >
            Your career on autopilot, <span className="text-gradient">with you in control.</span>
          </h1>
          <p className="mt-6 max-w-xl text-lg leading-relaxed text-muted">
            ZUILT is an AI career agent that learns your verified professional identity, finds
            opportunities that fit, and runs a campaign for every goal. You set how much it does on
            its own, and nothing goes out without your rules.
          </p>
          <div className="mt-8 flex flex-col gap-3 sm:flex-row sm:items-center">
            <ButtonLink href={SIGN_UP_HREF} size="lg" className="shadow-glow">
              Get early access
              <Icon name="arrow-right" className="h-4 w-4" />
            </ButtonLink>
            <ButtonLink href="#how-it-works" variant="secondary" size="lg">
              See how it works
            </ButtonLink>
          </div>
          <ul className="mt-8 flex flex-wrap gap-x-6 gap-y-2 text-sm text-muted">
            {['Free while in early access', 'Private by default', 'Approval control built in'].map(
              (t) => (
                <li key={t} className="flex items-center gap-2">
                  <Icon name="check" className="h-4 w-4 text-accent-700" />
                  {t}
                </li>
              ),
            )}
          </ul>
        </div>
        <HeroVisual />
      </div>
    </section>
  );
}

/** Product illustration built in code. Purely decorative; labelled as illustrative. */
function HeroVisual() {
  return (
    <figure className="relative mx-auto w-full max-w-lg motion-safe:animate-fade-up [animation-delay:120ms] lg:max-w-none">
      <div
        aria-hidden
        className="absolute -inset-6 -z-10 rounded-[2rem] bg-gradient-to-tr from-brand-200/60 via-violet-200/40 to-teal-100/60 blur-2xl"
      />
      <div aria-hidden className="relative">
        {/* Agent window */}
        <div className="overflow-hidden rounded-[1.4rem] border border-line bg-white shadow-raised">
          <div className="flex items-center justify-between border-b border-line bg-surface/70 px-4 py-3">
            <div className="flex items-center gap-2.5">
              <LogoMark className="h-6 w-6" />
              <div>
                <p className="text-[13px] font-semibold text-ink">ZUILT Agent</p>
                <p className="flex items-center gap-1.5 text-[11px] text-muted">
                  <span className="h-1.5 w-1.5 rounded-full bg-emerald-500 motion-safe:animate-pulse-dot" />
                  Campaign: Frontend Developer · Remote
                </p>
              </div>
            </div>
            <span
              className={cx(
                'hidden sm:inline-flex',
                'rounded-full bg-brand-50 px-2 py-0.5 text-[11px] font-medium text-brand-700 ring-1 ring-brand-100',
              )}
            >
              Autopilot
            </span>
          </div>
          <div className="flex flex-col gap-3 p-4 text-[13px] leading-relaxed">
            <div className="ml-auto max-w-[80%] rounded-2xl rounded-br-md bg-ink px-3.5 py-2.5 text-white">
              Find remote React roles that fit my profile, and skip agencies.
            </div>
            <div className="max-w-[88%] rounded-2xl rounded-bl-md bg-surface px-3.5 py-2.5 text-ink ring-1 ring-line">
              On it. I used your verified skills from your CV. One question first: are contract
              roles okay, or full-time only?
              <div className="mt-2.5 flex flex-wrap gap-1.5">
                <span className="rounded-full bg-white px-2.5 py-1 text-[12px] font-medium ring-1 ring-line-strong">
                  Full-time only
                </span>
                <span className="rounded-full bg-white px-2.5 py-1 text-[12px] font-medium ring-1 ring-line-strong">
                  Both are fine
                </span>
              </div>
            </div>
            <div className="flex items-center gap-2 rounded-xl border border-dashed border-brand-200 bg-brand-50/60 px-3 py-2 text-[12px] text-brand-800">
              <Icon name="search" className="h-3.5 w-3.5" />
              Searching job boards and company pages…
            </div>
          </div>
        </div>

        {/* Opportunity cards */}
        <div className="relative -mt-6 ml-6 flex flex-col gap-2.5 sm:ml-14 motion-safe:animate-float">
          {[
            { role: 'Senior Frontend Engineer', org: 'Fintech · Remote (EMEA)', fit: 'Strong fit' },
            { role: 'React Developer', org: 'Health tech · Remote', fit: 'Good fit' },
          ].map((o, i) => (
            <div
              key={o.role}
              className={cx(
                'flex items-center justify-between gap-3 rounded-2xl border border-line bg-white/95 px-4 py-3 shadow-raised backdrop-blur',
                i === 1 && 'mr-8 opacity-90',
              )}
            >
              <div className="flex min-w-0 items-center gap-3">
                <span className="grid h-9 w-9 shrink-0 place-items-center rounded-xl bg-gradient-to-br from-slate-100 to-slate-200 text-[12px] font-bold text-slate-600">
                  {o.role[0]}
                </span>
                <div className="min-w-0">
                  <p className="truncate text-[13px] font-semibold text-ink">{o.role}</p>
                  <p className="truncate text-[11.5px] text-muted">{o.org}</p>
                </div>
              </div>
              <span className="shrink-0 rounded-full bg-emerald-50 px-2 py-0.5 text-[11px] font-semibold text-emerald-700 ring-1 ring-emerald-200">
                {o.fit}
              </span>
            </div>
          ))}
        </div>
      </div>
      <figcaption className="mt-5 text-center text-xs text-subtle">
        Illustration of the product. Not real listings.
      </figcaption>
    </figure>
  );
}

function SectionHeading({
  eyebrow,
  title,
  description,
  id,
}: {
  eyebrow: string;
  title: ReactNode;
  description?: ReactNode;
  id: string;
}) {
  return (
    <div className="mx-auto max-w-2xl text-center">
      <p className="text-xs font-semibold uppercase tracking-[0.16em] text-brand">{eyebrow}</p>
      <h2 id={id} className="mt-3 text-3xl font-bold tracking-tight text-ink sm:text-4xl">
        {title}
      </h2>
      {description ? (
        <p className="mt-4 text-base leading-relaxed text-muted sm:text-lg">{description}</p>
      ) : null}
    </div>
  );
}

const STEPS: { title: string; body: string; icon: IconName }[] = [
  {
    icon: 'cv',
    title: 'Add your CV',
    body: 'Upload one or more CVs. ZUILT reads them into a professional profile where every fact shows its source, and nothing counts until you verify it.',
  },
  {
    icon: 'campaign',
    title: 'Start a campaign',
    body: 'One campaign per goal, like “Frontend Developer, Remote, UK”. Each has its own CVs, context and automation mode.',
  },
  {
    icon: 'compass',
    title: 'Let the agent work',
    body: 'Your agent asks the questions that matter, discovers opportunities and ranks how well each one fits.',
  },
  {
    icon: 'shield',
    title: 'Stay in charge',
    body: 'Review what it found, set what it may do without asking, and follow every step in your activity feed.',
  },
];

export function HowItWorks() {
  return (
    <section
      id="how-it-works"
      aria-labelledby="how-title"
      className="scroll-mt-20 border-y border-line bg-surface py-20 sm:py-28"
    >
      <div className="mx-auto max-w-6xl px-5 sm:px-8">
        <SectionHeading
          id="how-title"
          eyebrow="How it works"
          title="From CV to shortlist in four steps"
          description="Set it up once. Your agent keeps working on every campaign you run."
        />
        <ol className="mt-14 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          {STEPS.map((s, i) => (
            <li
              key={s.title}
              className="group relative rounded-card border border-line bg-white p-6 shadow-card transition-shadow hover:shadow-raised"
            >
              <div className="flex items-center justify-between">
                <span className="grid h-11 w-11 place-items-center rounded-xl bg-brand-50 text-brand ring-1 ring-brand-100">
                  <Icon name={s.icon} className="h-5 w-5" />
                </span>
                <span className="text-sm font-semibold text-subtle">0{i + 1}</span>
              </div>
              <h3 className="mt-5 text-base font-semibold text-ink">{s.title}</h3>
              <p className="mt-2 text-sm leading-relaxed text-muted">{s.body}</p>
            </li>
          ))}
        </ol>
      </div>
    </section>
  );
}

const FEATURES: {
  title: string;
  body: string;
  icon: IconName;
  soon?: boolean;
  wide?: boolean;
}[] = [
  {
    icon: 'agent',
    title: 'A central agent',
    body: 'One assistant for your whole career. It works from your verified profile and campaign context, asks clarifying questions, and keeps its suggestions grounded in what you told it.',
    wide: true,
  },
  {
    icon: 'campaign',
    title: 'Campaigns',
    body: 'Run several goals side by side, each with its own target, CVs, context and settings.',
  },
  {
    icon: 'user',
    title: 'CV library & verified identity',
    body: 'Every CV version kept. Extracted facts carry their source and stay suggestions until you confirm them.',
  },
  {
    icon: 'search',
    title: 'Opportunity discovery & matching',
    body: 'Finds jobs, gigs and programmes for each campaign, removes duplicates and estimates the fit against your profile.',
  },
  {
    icon: 'bolt',
    title: 'Automation modes',
    body: 'Autopilot by default: ZUILT sends the emails it writes, within daily limits. Turn on manual approval to review each one first.',
  },
  {
    icon: 'activity',
    title: 'Activity',
    body: 'A live feed of what your agent is doing and has done, visible only to you.',
  },
  {
    icon: 'send',
    title: 'Tailored applications & auto-apply',
    body: 'Application drafts tailored to each role, sent only under the rules you set.',
    soon: true,
  },
  {
    icon: 'plug',
    title: 'Integrations',
    body: 'Connect email and other accounts with clear, revocable permissions.',
    soon: true,
  },
];

export function Features() {
  return (
    <section id="features" aria-labelledby="features-title" className="scroll-mt-20 py-20 sm:py-28">
      <div className="mx-auto max-w-6xl px-5 sm:px-8">
        <SectionHeading
          id="features-title"
          eyebrow="Features"
          title="Everything a job search needs, in one place"
          description="Built for people who would rather spend their time preparing for interviews than filling in forms."
        />
        <ul className="mt-14 grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {FEATURES.map((f) => (
            <li
              key={f.title}
              className={cx(
                'relative overflow-hidden rounded-card border p-6 transition-shadow hover:shadow-raised',
                f.wide
                  ? 'border-transparent bg-ink text-white shadow-raised sm:col-span-2 lg:col-span-1 lg:row-span-2'
                  : 'border-line bg-white shadow-card',
              )}
            >
              {f.wide ? (
                <div
                  aria-hidden
                  className="absolute inset-0 bg-[radial-gradient(80%_60%_at_100%_0%,rgb(98_98_241/0.5),transparent),radial-gradient(60%_50%_at_0%_100%,rgb(14_165_164/0.3),transparent)]"
                />
              ) : null}
              <div className="relative flex h-full flex-col">
                <div className="flex items-center justify-between gap-3">
                  <span
                    className={cx(
                      'grid h-11 w-11 place-items-center rounded-xl ring-1',
                      f.wide
                        ? 'bg-white/10 text-white ring-white/20'
                        : 'bg-brand-50 text-brand ring-brand-100',
                    )}
                  >
                    <Icon name={f.icon} className="h-5 w-5" />
                  </span>
                  {f.soon ? <Badge tone="warning">Coming soon</Badge> : null}
                </div>
                <h3 className={cx('mt-5 text-base font-semibold', f.wide ? 'text-xl' : 'text-ink')}>
                  {f.title}
                </h3>
                <p
                  className={cx(
                    'mt-2 text-sm leading-relaxed',
                    f.wide ? 'text-slate-300' : 'text-muted',
                  )}
                >
                  {f.body}
                </p>
                {f.wide ? (
                  <div aria-hidden className="mt-auto flex flex-col gap-2 pt-8 text-[13px]">
                    {['Profile', 'Campaign context', 'Clarifications'].map((t, i) => (
                      <div
                        key={t}
                        className="flex items-center justify-between rounded-xl bg-white/[0.07] px-3 py-2 ring-1 ring-white/10"
                      >
                        <span className="text-slate-200">{t}</span>
                        <span className="text-[11px] text-slate-400">
                          {['verified facts', 'scoped to campaign', 'saved at scope'][i]}
                        </span>
                      </div>
                    ))}
                  </div>
                ) : null}
              </div>
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}

const TRUST: { title: string; body: string; icon: IconName }[] = [
  {
    icon: 'shield',
    title: 'You stay in control',
    body: 'Autopilot works inside fixed limits: at most 20 emails a day, one per company, never the same person twice, an opt-out line on every email. Turn on manual approval to review each email first. Every change is recorded.',
  },
  {
    icon: 'check',
    title: 'Approvals, not surprises',
    body: 'Actions that go out on your behalf pass your approval rules first. You can see what was done, when, and why.',
  },
  {
    icon: 'lock',
    title: 'Private by default',
    body: 'Your profile, CVs and conversations live in your workspace. CV files are stored privately, and your agent conversations are visible only to you.',
  },
  {
    icon: 'sparkle',
    title: 'Nothing made up',
    body: 'Facts come from your documents and your answers, and show where they came from. If something is not configured, ZUILT says so instead of guessing.',
  },
];

export function Trust() {
  return (
    <section
      id="trust"
      aria-labelledby="trust-title"
      className="relative scroll-mt-20 overflow-hidden bg-ink py-20 text-white sm:py-28"
    >
      <div
        aria-hidden
        className="absolute inset-0 bg-[radial-gradient(50%_50%_at_15%_0%,rgb(98_98_241/0.35),transparent),radial-gradient(40%_40%_at_95%_100%,rgb(14_165_164/0.25),transparent)]"
      />
      <div
        aria-hidden
        className="bg-grid-light absolute inset-0 [mask-image:linear-gradient(to_bottom,black,transparent)]"
      />
      <div className="relative mx-auto grid max-w-6xl gap-12 px-5 sm:px-8 lg:grid-cols-[0.9fr_1.1fr] lg:gap-16">
        <div>
          <p className="text-xs font-semibold uppercase tracking-[0.16em] text-brand-300">
            Trust & safety
          </p>
          <h2 id="trust-title" className="mt-3 text-3xl font-bold tracking-tight sm:text-4xl">
            Automation that answers to you
          </h2>
          <p className="mt-4 text-base leading-relaxed text-slate-300 sm:text-lg">
            An agent that applies for jobs in your name should earn your trust step by step. ZUILT
            is built around approvals, clear records and your private data.
          </p>
          <div className="mt-8 rounded-card border border-white/10 bg-white/[0.04] p-5" aria-hidden>
            <p className="text-xs font-medium uppercase tracking-wider text-slate-400">
              Automation mode
            </p>
            <div className="mt-3 grid grid-cols-2 gap-1 rounded-xl bg-white/[0.06] p-1 text-center text-[12.5px] font-medium">
              <span className="rounded-lg bg-white px-2 py-2 text-ink shadow">Autopilot</span>
              <span className="px-2 py-2 text-slate-300">Manual approval</span>
            </div>
            <p className="mt-3 text-xs text-slate-400">
              Autopilot is the default; one switch in Settings makes every email wait for you.
            </p>
          </div>
        </div>
        <ul className="grid gap-4 sm:grid-cols-2">
          {TRUST.map((t) => (
            <li key={t.title} className="rounded-card border border-white/10 bg-white/[0.04] p-6">
              <span className="grid h-10 w-10 place-items-center rounded-xl bg-white/10 ring-1 ring-white/15">
                <Icon name={t.icon} className="h-5 w-5" />
              </span>
              <h3 className="mt-5 text-base font-semibold">{t.title}</h3>
              <p className="mt-2 text-sm leading-relaxed text-slate-300">{t.body}</p>
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}

export const FAQ_ITEMS: { q: string; a: string }[] = [
  {
    q: 'What does “early access” mean?',
    a: 'ZUILT is just launching. You can create an account today and use what is ready: your professional profile, CV library, campaigns, the central agent, opportunity discovery and the activity feed. New capabilities arrive in stages, and early members help shape them.',
  },
  {
    q: 'Will ZUILT email companies without asking me?',
    a: 'By default, yes: that is Autopilot. It sends from your own Gmail, at most 20 emails a day, one per company, never the same person twice, each with an opt-out line. Turn on manual approval in Settings and every email waits in the chat for Approve, Edit or Not now.',
  },
  {
    q: 'Where does my data go?',
    a: 'Your profile, CVs, campaigns and conversations are stored in your private workspace. CV files are kept in private storage, and conversations with your agent are visible only to you.',
  },
  {
    q: 'How does matching work?',
    a: 'Discovered opportunities are de-duplicated and scored against your profile and campaign target. Today the score is a rule-based estimate and is labelled as one, so you always know how it was made.',
  },
  {
    q: 'Can I run more than one job search at once?',
    a: 'Yes. Create a campaign for each goal. Each has its own CVs, context and automation mode, and your agent keeps them separate.',
  },
  {
    q: 'Does it cost anything?',
    a: 'ZUILT is free while in early access. Plans for heavier automation will come later, and you will see them before anything changes.',
  },
];

export function Faq() {
  return (
    <section id="faq" aria-labelledby="faq-title" className="scroll-mt-20 py-20 sm:py-28">
      <div className="mx-auto max-w-3xl px-5 sm:px-8">
        <SectionHeading id="faq-title" eyebrow="FAQ" title="Questions, answered" />
        <div className="mt-12 divide-y divide-line rounded-card border border-line bg-white shadow-card">
          {FAQ_ITEMS.map((item) => (
            <details key={item.q} className="group px-6 [&_summary::-webkit-details-marker]:hidden">
              <summary className="flex cursor-pointer list-none items-center justify-between gap-4 py-5 text-left text-[15px] font-semibold text-ink">
                {item.q}
                <span
                  aria-hidden
                  className="grid h-7 w-7 shrink-0 place-items-center rounded-full bg-surface text-muted transition-transform group-open:rotate-45"
                >
                  <Icon name="plus" className="h-4 w-4" />
                </span>
              </summary>
              <p className="-mt-1 pb-5 text-sm leading-relaxed text-muted">{item.a}</p>
            </details>
          ))}
        </div>
      </div>
    </section>
  );
}

export function FinalCta() {
  return (
    <section
      id="early-access"
      aria-labelledby="cta-title"
      className="scroll-mt-20 px-5 pb-20 sm:px-8 sm:pb-28"
    >
      <div className="relative mx-auto max-w-6xl overflow-hidden rounded-[2rem] bg-gradient-to-br from-brand-700 via-brand-600 to-violet-700 px-6 py-16 text-center text-white shadow-glow sm:px-12 sm:py-20">
        <div
          aria-hidden
          className="bg-grid-light absolute inset-0 [mask-image:radial-gradient(60%_70%_at_50%_50%,black,transparent)]"
        />
        <div className="relative mx-auto max-w-2xl">
          <span className="inline-flex items-center gap-2 rounded-full bg-white/15 px-3 py-1 text-xs font-semibold ring-1 ring-white/25">
            <span className="h-1.5 w-1.5 rounded-full bg-emerald-300 motion-safe:animate-pulse-dot" />
            Now launching · early access open
          </span>
          <h2 id="cta-title" className="mt-5 text-3xl font-bold tracking-tight sm:text-5xl">
            Be one of the first to let an agent run your job search.
          </h2>
          <p className="mx-auto mt-5 max-w-xl text-base leading-relaxed text-brand-100 sm:text-lg">
            We&apos;re just launching. Join early, set up your profile in minutes and help shape
            what ZUILT does next.
          </p>
          <div className="mt-9 flex flex-col justify-center gap-3 sm:flex-row">
            <ButtonLink
              href={SIGN_UP_HREF}
              size="lg"
              variant="secondary"
              className="border-transparent text-brand-800 hover:bg-brand-50"
            >
              Join early access
              <Icon name="arrow-right" className="h-4 w-4" />
            </ButtonLink>
            <ButtonLink
              href={SIGN_IN_HREF}
              size="lg"
              variant="ghost"
              className="text-white ring-1 ring-white/30 hover:bg-white/10 hover:text-white"
            >
              I already have an account
            </ButtonLink>
          </div>
        </div>
      </div>
    </section>
  );
}

export function Footer() {
  return (
    <footer className="border-t border-line bg-surface">
      <div className="mx-auto flex max-w-6xl flex-col gap-8 px-5 py-12 sm:px-8 md:flex-row md:items-start md:justify-between">
        <div className="max-w-xs">
          <Brand />
          <p className="mt-3 text-sm leading-relaxed text-muted">
            The AI career and opportunity agent that works for you, under your rules.
          </p>
        </div>
        <nav aria-label="Footer" className="grid grid-cols-2 gap-x-14 gap-y-3 text-sm">
          <p className="col-span-2 text-xs font-semibold uppercase tracking-wider text-subtle sm:col-span-1">
            Product
          </p>
          <span className="hidden sm:block" />
          {NAV_LINKS.map((l) => (
            <a key={l.href} href={l.href} className="text-muted hover:text-ink">
              {l.label}
            </a>
          ))}
          <Link href={SIGN_UP_HREF} className="text-muted hover:text-ink">
            Create account
          </Link>
          <Link href={SIGN_IN_HREF} className="text-muted hover:text-ink">
            Sign in
          </Link>
        </nav>
      </div>
      <div className="border-t border-line">
        <p className="mx-auto max-w-6xl px-5 py-6 text-xs text-subtle sm:px-8">
          © {new Date().getFullYear()} ZUILT. Early access.
        </p>
      </div>
    </footer>
  );
}
