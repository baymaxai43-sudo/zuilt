import Link from 'next/link';
import type { Route } from 'next';
import type {
  ButtonHTMLAttributes,
  HTMLAttributes,
  InputHTMLAttributes,
  ReactNode,
  SelectHTMLAttributes,
  TextareaHTMLAttributes,
} from 'react';

/**
 * ZUILT design system primitives (Tailwind, tokens in app/globals.css). Server-safe:
 * nothing here uses state. Interactive primitives (Dialog, Toast) live in
 * ui-client.tsx. No sample data lives here.
 */

export function cx(...classes: Array<string | false | null | undefined>): string {
  return classes.filter(Boolean).join(' ');
}

// ---- Brand ------------------------------------------------------------------

export function LogoMark({ className = 'h-7 w-7' }: { className?: string }) {
  return (
    <span
      aria-hidden
      className={cx(
        'inline-grid shrink-0 place-items-center rounded-[0.7rem] bg-ink text-white shadow-[0_6px_16px_-6px_rgb(11_16_32/0.55)]',
        className,
      )}
    >
      <svg viewBox="0 0 24 24" className="h-[58%] w-[58%]" fill="none">
        <path
          d="M6 6.5h12L6 17.5h12"
          stroke="currentColor"
          strokeWidth="2.6"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    </span>
  );
}

/** The ZUILT wordmark. Links home unless `href` is null. */
export function Brand({
  href = '/',
  tone = 'dark',
}: {
  href?: Route | null;
  tone?: 'dark' | 'light';
}) {
  const content = (
    <span className="inline-flex items-center gap-2.5">
      <LogoMark />
      <span
        className={cx(
          'text-[15px] font-bold tracking-[0.14em]',
          tone === 'light' ? 'text-white' : 'text-ink',
        )}
      >
        ZUILT
      </span>
    </span>
  );
  if (href === null) return content;
  return (
    <Link href={href} className="inline-flex rounded-lg" aria-label="ZUILT home">
      {content}
    </Link>
  );
}

// ---- Layout -----------------------------------------------------------------

export function Card({
  children,
  className = '',
  as: Tag = 'section',
  padded = true,
}: {
  children: ReactNode;
  className?: string;
  as?: 'section' | 'div' | 'article' | 'li';
  padded?: boolean;
}) {
  return (
    <Tag
      className={cx(
        'glass-card w-full',
        padded && 'p-5 sm:p-7',
        className,
      )}
    >
      {children}
    </Tag>
  );
}

/** Section title inside a card. */
export function CardHeader({
  title,
  description,
  actions,
}: {
  title: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <div className="mb-5 flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
      <div className="min-w-0">
        <h2 className="text-base font-semibold tracking-tight text-ink sm:text-lg">{title}</h2>
        {description ? (
          <p className="mt-1 text-sm leading-relaxed text-muted">{description}</p>
        ) : null}
      </div>
      {actions ? <div className="flex shrink-0 flex-wrap gap-2">{actions}</div> : null}
    </div>
  );
}

/**
 * Hark-style settings group: a small title (and one line) above one rounded frosted group
 * whose rows are split by hairlines. Rows are `SettingsRow`s or any element.
 */
export function SettingsSection({
  title,
  description,
  id,
  tone = 'default',
  children,
}: {
  title: ReactNode;
  description?: ReactNode;
  id?: string;
  tone?: 'default' | 'danger';
  children: ReactNode;
}) {
  return (
    <section aria-labelledby={id ? `${id}-title` : undefined} className="flex flex-col gap-2">
      <div className="px-1 sm:px-2">
        <h2
          id={id ? `${id}-title` : undefined}
          className={cx(
            'scroll-mt-20 text-[13px] font-semibold uppercase tracking-[0.1em]',
            tone === 'danger' ? 'text-red-700' : 'text-muted',
          )}
        >
          <span id={id}>{title}</span>
        </h2>
        {description ? (
          <p className="mt-1 text-sm leading-relaxed text-muted">{description}</p>
        ) : null}
      </div>
      <div className="settings-group">{children}</div>
    </section>
  );
}

/** One row of a SettingsSection: a label (and hint) on the left, a control on the right. */
export function SettingsRow({
  label,
  hint,
  children,
  stack = false,
}: {
  label?: ReactNode;
  hint?: ReactNode;
  children?: ReactNode;
  /** Put the control under the label instead of beside it. */
  stack?: boolean;
}) {
  return (
    <div
      className={cx(
        'flex gap-3 px-4 py-3.5 sm:px-5 sm:py-4',
        stack ? 'flex-col' : 'flex-col sm:flex-row sm:items-center sm:justify-between',
      )}
    >
      {label || hint ? (
        <div className="min-w-0">
          {label ? <p className="text-[15px] font-medium text-ink">{label}</p> : null}
          {hint ? <p className="mt-0.5 text-sm leading-relaxed text-muted">{hint}</p> : null}
        </div>
      ) : null}
      {children ? (
        <div className={cx('min-w-0', stack ? '' : 'sm:shrink-0')}>{children}</div>
      ) : null}
    </div>
  );
}

/** Centered single-column shell for onboarding and other focused flows. */
export function PageShell({ children, wide = false }: { children: ReactNode; wide?: boolean }) {
  return (
    <div className="relative min-h-dvh overflow-hidden">
      <main
        className={cx(
          'relative mx-auto flex min-h-dvh w-full flex-col justify-center gap-6 px-4 py-12 sm:px-6',
          wide ? 'max-w-2xl' : 'max-w-md',
        )}
      >
        {children}
      </main>
    </div>
  );
}

/** Title row at the top of every signed-in page. */
export function PageHeader({
  title,
  description,
  eyebrow,
  actions,
}: {
  title: ReactNode;
  description?: ReactNode;
  eyebrow?: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <header className="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
      <div className="min-w-0">
        {eyebrow ? (
          <p className="mb-1.5 text-xs font-semibold uppercase tracking-[0.14em] text-brand">
            {eyebrow}
          </p>
        ) : null}
        <h1 className="text-2xl font-bold tracking-tight text-ink sm:text-[1.75rem]">{title}</h1>
        {description ? (
          <p className="mt-1.5 max-w-2xl text-sm leading-relaxed text-muted">{description}</p>
        ) : null}
      </div>
      {actions ? <div className="flex shrink-0 flex-wrap items-center gap-2">{actions}</div> : null}
    </header>
  );
}

// ---- Buttons ----------------------------------------------------------------

export type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger' | 'subtle';
export type ButtonSize = 'sm' | 'md' | 'lg';

export function buttonClasses({
  variant = 'primary',
  size = 'md',
  className = '',
}: { variant?: ButtonVariant; size?: ButtonSize; className?: string } = {}): string {
  const styles: Record<ButtonVariant, string> = {
    primary:
      'bg-ink text-white shadow-[0_8px_20px_-10px_rgb(11_16_32/0.6)] hover:bg-black disabled:bg-slate-400',
    secondary:
      'border border-white/80 bg-white/75 text-ink shadow-card backdrop-blur hover:bg-white disabled:text-slate-400',
    subtle: 'bg-white/60 text-ink hover:bg-white/90 disabled:text-slate-400',
    ghost: 'text-muted hover:bg-white/60 hover:text-ink disabled:text-slate-300',
    danger: 'bg-red-600 text-white hover:bg-red-700 disabled:bg-red-300',
  };
  const sizes: Record<ButtonSize, string> = {
    sm: 'h-8 gap-1.5 rounded-full px-3.5 text-[13px]',
    md: 'h-10 gap-2 rounded-full px-5 text-sm',
    lg: 'h-12 gap-2 rounded-full px-7 text-[15px]',
  };
  return cx(
    'inline-flex select-none items-center justify-center whitespace-nowrap font-semibold transition-colors duration-150 focus:outline-none focus-visible:ring-2 focus-visible:ring-ink/30 focus-visible:ring-offset-2 disabled:cursor-not-allowed',
    sizes[size],
    styles[variant],
    className,
  );
}

export function Button({
  variant = 'primary',
  size = 'md',
  className = '',
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: ButtonVariant; size?: ButtonSize }) {
  return <button className={buttonClasses({ variant, size, className })} {...props} />;
}

export function ButtonLink({
  href,
  variant = 'primary',
  size = 'md',
  className = '',
  children,
  ...rest
}: {
  href: Route | string;
  variant?: ButtonVariant;
  size?: ButtonSize;
  className?: string;
  children: ReactNode;
} & Omit<HTMLAttributes<HTMLAnchorElement>, 'href'>) {
  return (
    <Link href={href as Route} className={buttonClasses({ variant, size, className })} {...rest}>
      {children}
    </Link>
  );
}

export function Spinner({ className = 'h-4 w-4' }: { className?: string }) {
  return (
    <svg aria-hidden viewBox="0 0 24 24" className={cx('animate-spin', className)} fill="none">
      <circle cx="12" cy="12" r="9" stroke="currentColor" strokeOpacity="0.25" strokeWidth="3" />
      <path d="M21 12a9 9 0 0 0-9-9" stroke="currentColor" strokeWidth="3" strokeLinecap="round" />
    </svg>
  );
}

// ---- Form controls ----------------------------------------------------------

/** Shared look of text inputs, selects and textareas. */
export const controlClass =
  'w-full rounded-control border border-white/80 bg-white/80 px-3.5 py-2.5 text-[15px] text-ink shadow-[0_1px_2px_rgb(15_23_42/0.04)] outline-none transition placeholder:text-subtle hover:border-slate-300 focus:border-ink/40 focus:ring-4 focus:ring-ink/10 disabled:cursor-not-allowed disabled:bg-slate-50 disabled:text-slate-500 aria-invalid:border-red-500 aria-invalid:ring-red-500/15 sm:text-sm';

export function Label({ htmlFor, children }: { htmlFor: string; children: ReactNode }) {
  return (
    <label htmlFor={htmlFor} className="text-sm font-medium text-ink">
      {children}
    </label>
  );
}

export function Field({
  label,
  error,
  hint,
  id,
  className,
  ...input
}: InputHTMLAttributes<HTMLInputElement> & {
  label: string;
  id: string;
  error?: string | undefined;
  hint?: string;
}) {
  const describedBy = error ? `${id}-error` : hint ? `${id}-hint` : undefined;
  return (
    <div className="flex flex-col gap-1.5">
      <Label htmlFor={id}>{label}</Label>
      <input
        id={id}
        aria-invalid={error ? true : undefined}
        aria-describedby={describedBy}
        className={cx(controlClass, className)}
        {...input}
      />
      <FieldMessage id={id} error={error} hint={hint} />
    </div>
  );
}

/** Alias of Field for new code. */
export const Input = Field;

export function TextAreaField({
  label,
  error,
  hint,
  id,
  className,
  ...props
}: TextareaHTMLAttributes<HTMLTextAreaElement> & {
  label: string;
  id: string;
  error?: string | undefined;
  hint?: string;
}) {
  const describedBy = error ? `${id}-error` : hint ? `${id}-hint` : undefined;
  return (
    <div className="flex flex-col gap-1.5">
      <Label htmlFor={id}>{label}</Label>
      <textarea
        id={id}
        aria-invalid={error ? true : undefined}
        aria-describedby={describedBy}
        className={cx(controlClass, 'min-h-24', className)}
        {...props}
      />
      <FieldMessage id={id} error={error} hint={hint} />
    </div>
  );
}

export function SelectField({
  label,
  hint,
  id,
  className,
  children,
  ...props
}: SelectHTMLAttributes<HTMLSelectElement> & { label: string; id: string; hint?: string }) {
  return (
    <div className="flex flex-col gap-1.5">
      <Label htmlFor={id}>{label}</Label>
      <select
        id={id}
        aria-describedby={hint ? `${id}-hint` : undefined}
        className={cx(controlClass, className)}
        {...props}
      >
        {children}
      </select>
      <FieldMessage id={id} hint={hint} />
    </div>
  );
}

function FieldMessage({
  id,
  error,
  hint,
}: {
  id: string;
  error?: string | undefined;
  hint?: string | undefined;
}) {
  if (error) {
    return (
      <p id={`${id}-error`} className="text-sm text-red-600">
        {error}
      </p>
    );
  }
  if (hint) {
    return (
      <p id={`${id}-hint`} className="text-[13px] text-muted">
        {hint}
      </p>
    );
  }
  return null;
}

// ---- Feedback ---------------------------------------------------------------

export type BadgeTone = 'neutral' | 'brand' | 'success' | 'warning' | 'danger' | 'info';

export function badgeClasses(tone: BadgeTone = 'neutral'): string {
  const tones: Record<BadgeTone, string> = {
    neutral: 'bg-slate-100 text-slate-700 ring-slate-200',
    brand: 'bg-brand-50 text-brand-700 ring-brand-200',
    success: 'bg-emerald-50 text-emerald-700 ring-emerald-200',
    warning: 'bg-amber-50 text-amber-800 ring-amber-200',
    danger: 'bg-red-50 text-red-700 ring-red-200',
    info: 'bg-sky-50 text-sky-800 ring-sky-200',
  };
  return cx(
    'inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-xs font-medium ring-1 ring-inset',
    tones[tone],
  );
}

export function Badge({
  tone = 'neutral',
  children,
  className = '',
  dot = false,
}: {
  tone?: BadgeTone;
  children: ReactNode;
  className?: string;
  dot?: boolean;
}) {
  return (
    <span className={cx(badgeClasses(tone), className)}>
      {dot ? <span aria-hidden className="h-1.5 w-1.5 rounded-full bg-current" /> : null}
      {children}
    </span>
  );
}

export function Alert({
  tone = 'error',
  title,
  children,
}: {
  tone?: 'error' | 'info' | 'success' | 'warning';
  title?: ReactNode;
  children: ReactNode;
}) {
  const styles = {
    error: 'border-red-200 bg-red-50/80 text-red-800',
    info: 'border-brand-100 bg-brand-50/70 text-slate-700',
    success: 'border-emerald-200 bg-emerald-50/80 text-emerald-800',
    warning: 'border-amber-200 bg-amber-50/80 text-amber-900',
  }[tone];
  const icon = {
    error:
      'M12 8v5m0 3h.01M10.3 3.9 2.4 17.6A2 2 0 0 0 4.1 20.6h15.8a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z',
    warning:
      'M12 8v5m0 3h.01M10.3 3.9 2.4 17.6A2 2 0 0 0 4.1 20.6h15.8a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z',
    info: 'M12 16v-4m0-4h.01M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0Z',
    success: 'm8.5 12.5 2.5 2.5 5-5.5M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0Z',
  }[tone];
  return (
    <div
      role={tone === 'error' ? 'alert' : 'status'}
      className={cx('flex gap-3 rounded-control border px-4 py-3 text-sm leading-relaxed', styles)}
    >
      <svg aria-hidden viewBox="0 0 24 24" className="mt-0.5 h-4 w-4 shrink-0" fill="none">
        <path
          d={icon}
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
      <div className="min-w-0">
        {title ? <p className="font-semibold">{title}</p> : null}
        {children}
      </div>
    </div>
  );
}

/** Friendly empty state: an icon, a title, one line, and an optional next step. */
export function EmptyState({
  title,
  description,
  action,
  icon = 'sparkle',
  compact = false,
}: {
  title: ReactNode;
  description?: ReactNode;
  action?: ReactNode;
  icon?: IconName;
  compact?: boolean;
}) {
  return (
    <div
      className={cx(
        'flex flex-col items-center rounded-card border border-dashed border-line-strong bg-white/60 text-center',
        compact ? 'px-4 py-8' : 'px-6 py-12',
      )}
    >
      <span className="grid h-11 w-11 place-items-center rounded-xl bg-brand-50 text-brand ring-1 ring-brand-100">
        <Icon name={icon} className="h-5 w-5" />
      </span>
      <h3 className="mt-4 text-[15px] font-semibold text-ink">{title}</h3>
      {description ? (
        <p className="mt-1 max-w-sm text-sm leading-relaxed text-muted">{description}</p>
      ) : null}
      {action ? <div className="mt-5">{action}</div> : null}
    </div>
  );
}

export function Skeleton({ className = 'h-4 w-full' }: { className?: string }) {
  return <div aria-hidden className={cx('skeleton animate-shimmer rounded-lg', className)} />;
}

/** Loading placeholder for a signed-in page (used by loading.tsx files). */
export function PageSkeleton({ label = 'Loading' }: { label?: string }) {
  return (
    <div className="flex flex-col gap-6" role="status" aria-live="polite">
      <span className="sr-only">{label}…</span>
      <div className="flex flex-col gap-2">
        <Skeleton className="h-3 w-24" />
        <Skeleton className="h-8 w-64" />
        <Skeleton className="h-4 w-80 max-w-full" />
      </div>
      <div className="grid gap-4 sm:grid-cols-2">
        {[0, 1, 2, 3].map((i) => (
          <div key={i} className="glass-card p-6">
            <Skeleton className="h-5 w-40" />
            <Skeleton className="mt-4 h-3 w-full" />
            <Skeleton className="mt-2 h-3 w-5/6" />
            <Skeleton className="mt-2 h-3 w-2/3" />
          </div>
        ))}
      </div>
    </div>
  );
}

// ---- Tabs (link-based, for server-rendered views) -------------------------------

export function Tabs({
  label,
  items,
}: {
  label: string;
  items: { href: Route | string; label: ReactNode; current: boolean }[];
}) {
  return (
    <nav aria-label={label} className="flex w-full overflow-x-auto">
      <div className="glass inline-flex gap-1 rounded-full p-1">
        {items.map((item) => (
          <Link
            key={String(item.href)}
            href={item.href as Route}
            aria-current={item.current ? 'page' : undefined}
            className={cx(
              'whitespace-nowrap rounded-full px-4 py-1.5 text-sm font-medium transition-colors',
              item.current
                ? 'bg-ink text-white shadow-sm'
                : 'text-muted hover:bg-white/70 hover:text-ink',
            )}
          >
            {item.label}
          </Link>
        ))}
      </div>
    </nav>
  );
}

// ---- Icons --------------------------------------------------------------------

export type IconName =
  | 'home'
  | 'agent'
  | 'campaign'
  | 'cv'
  | 'search'
  | 'send'
  | 'activity'
  | 'plug'
  | 'card'
  | 'settings'
  | 'sparkle'
  | 'shield'
  | 'check'
  | 'user'
  | 'users'
  | 'lock'
  | 'arrow-right'
  | 'bolt'
  | 'mail'
  | 'plus'
  | 'compass'
  | 'stop'
  | 'arrow-up'
  | 'arrow-down'
  | 'sliders'
  | 'paperclip'
  | 'chat'
  | 'menu'
  | 'more'
  | 'pencil'
  | 'trash';

const ICON_PATHS: Record<IconName, string> = {
  home: 'M3 10.5 12 3l9 7.5V20a1 1 0 0 1-1 1h-5v-6h-6v6H4a1 1 0 0 1-1-1v-9.5Z',
  agent:
    'M12 3v2m-6 4h12a2 2 0 0 1 2 2v6a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-6a2 2 0 0 1 2-2Zm3 4.5h.01M15 13.5h.01M9.5 16.5h5',
  campaign: 'M4 20V5a1 1 0 0 1 1.4-.9l13 5.5a1 1 0 0 1 0 1.8L6 16.9M4 20h4',
  cv: 'M7 3h7l5 5v12a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1Zm7 0v5h5M9.5 13h5m-5 3.5h5',
  search: 'm20 20-4.2-4.2M18 11a7 7 0 1 1-14 0 7 7 0 0 1 14 0Z',
  send: 'M21 3 10.5 13.5M21 3l-6.5 18-4-7.5L3 9.5 21 3Z',
  activity: 'M3 12h4l3-8 4 16 3-8h4',
  plug: 'M9 3v5m6-5v5M6 8h12v3a6 6 0 0 1-12 0V8Zm6 9v4',
  card: 'M3 7a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Zm0 3h18M7 15h3',
  settings:
    'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6Zm7.4-3a7.4 7.4 0 0 0-.1-1.3l2-1.6-2-3.4-2.4 1a7.6 7.6 0 0 0-2.2-1.3L14.4 3h-4l-.4 2.4a7.6 7.6 0 0 0-2.2 1.3l-2.4-1-2 3.4 2 1.6a7.4 7.4 0 0 0 0 2.6l-2 1.6 2 3.4 2.4-1a7.6 7.6 0 0 0 2.2 1.3l.4 2.4h4l.4-2.4a7.6 7.6 0 0 0 2.2-1.3l2.4 1 2-3.4-2-1.6c.1-.4.1-.9.1-1.3Z',
  sparkle:
    'M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8L12 3Zm7 12 .8 2.2L22 18l-2.2.8L19 21l-.8-2.2L16 18l2.2-.8L19 15Z',
  shield: 'M12 3 4 6v6c0 4.5 3.4 8.3 8 9 4.6-.7 8-4.5 8-9V6l-8-3Zm-3 9 2 2 4-4',
  check: 'm5 12.5 4.5 4.5L19 7.5',
  user: 'M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8Zm-7 9a7 7 0 0 1 14 0',
  users:
    'M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8Zm-6.5 10a6.5 6.5 0 0 1 13 0M16 3.3a4 4 0 0 1 0 7.4M18.5 14.5A6.5 6.5 0 0 1 21.5 21',
  lock: 'M6 11h12a1 1 0 0 1 1 1v8a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1v-8a1 1 0 0 1 1-1Zm2 0V7a4 4 0 1 1 8 0v4',
  'arrow-right': 'M5 12h14m-6-6 6 6-6 6',
  bolt: 'M13 2 4 14h7l-1 8 9-12h-7l1-8Z',
  mail: 'M4 5h16a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1Zm-1 1 9 7 9-7',
  plus: 'M12 5v14m-7-7h14',
  compass: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18Zm3.5-12.5-2 5-5 2 2-5 5-2Z',
  stop: 'M7 7h10v10H7z',
  'arrow-up': 'M12 19V5m-6 6 6-6 6 6',
  'arrow-down': 'M12 5v14m-6-6 6 6 6-6',
  sliders: 'M4 7h10m4 0h2M4 17h4m4 0h8M16 5v4M10 15v4',
  paperclip:
    'm20 11.5-8.1 8.1a5 5 0 0 1-7.1-7.1l8.5-8.5a3.3 3.3 0 0 1 4.7 4.7l-8.5 8.5a1.7 1.7 0 0 1-2.4-2.4l7.8-7.8',
  chat: 'M4 5h16a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H9l-5 4v-4H4a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1Z',
  menu: 'M4 6h16M4 12h16M4 18h16',
  more: 'M6 12h.01M12 12h.01M18 12h.01',
  pencil: 'm4 20 4.5-1 10-10a2.1 2.1 0 0 0-3-3l-10 10L4 20Zm9.5-12.5 3 3',
  trash: 'M4 7h16M10 11v6m4-6v6M6 7l1 13h10l1-13M9 7V4h6v3',
};

export function Icon({ name, className = 'h-4 w-4' }: { name: IconName; className?: string }) {
  return (
    <svg aria-hidden viewBox="0 0 24 24" className={className} fill="none">
      <path
        d={ICON_PATHS[name]}
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function NotConfiguredNotice() {
  return (
    <Alert tone="info">
      Sign-in is not available yet: this deployment has no Supabase project configured. Set{' '}
      <code>NEXT_PUBLIC_SUPABASE_URL</code> and <code>NEXT_PUBLIC_SUPABASE_ANON_KEY</code>.
    </Alert>
  );
}
