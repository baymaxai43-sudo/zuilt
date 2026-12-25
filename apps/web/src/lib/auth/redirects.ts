/**
 * Post-authentication redirect targets. Only same-site relative paths are accepted,
 * so `?next=` can never send a user to another origin (open-redirect protection).
 */

export const DEFAULT_AFTER_AUTH = '/app';

export function safeNextPath(next: unknown, fallback: string = DEFAULT_AFTER_AUTH): string {
  if (typeof next !== 'string' || next.length === 0 || next.length > 512) return fallback;
  // Must be a path: starts with a single "/", no scheme-relative "//" or "/\".
  if (!next.startsWith('/') || next.startsWith('//') || next.startsWith('/\\')) return fallback;
  // Reject control characters and backslashes outright (browser normalisation tricks).
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f\\]/.test(next)) return fallback;
  try {
    const base = 'http://zuilt.invalid';
    const url = new URL(next, base);
    if (url.origin !== base) return fallback;
    // Never bounce back into the auth endpoints themselves.
    if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/auth/')) return fallback;
    return `${url.pathname}${url.search}`;
  } catch {
    return fallback;
  }
}

export function loginPath(next?: string): string {
  const target = safeNextPath(next, '');
  return target ? `/login?next=${encodeURIComponent(target)}` : '/login';
}

/** Routes that require a signed-in user (also enforced server-side in each page). */
export function isProtectedPath(pathname: string): boolean {
  return (
    pathname === '/app' ||
    pathname.startsWith('/app/') ||
    pathname === '/onboarding' ||
    pathname.startsWith('/onboarding/')
  );
}
