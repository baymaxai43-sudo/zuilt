import { parse, serialize, type SerializeOptions } from 'cookie';

/**
 * Request-scoped cookie store for API route handlers.
 *
 * Reads come from the request's `Cookie` header; writes are collected and turned
 * into `Set-Cookie` headers by the route wrapper (on success AND error responses).
 * Supabase's SSR client reads/writes the session through `getAll`/`setAll`, so the
 * same jar also carries the cache-control headers it asks for when it sets a session.
 */

export interface CookieToSet {
  name: string;
  value: string;
  options: SerializeOptions;
}

export interface CookieAdapter {
  getAll(): { name: string; value: string }[];
  setAll(cookies: CookieToSet[], headers?: Record<string, string>): void;
}

export class CookieJar implements CookieAdapter {
  private readonly values = new Map<string, string>();
  private readonly pending = new Map<string, CookieToSet>();
  private readonly extraHeaders: Record<string, string> = {};

  constructor(cookieHeader: string | null) {
    if (cookieHeader) {
      for (const [name, value] of Object.entries(parse(cookieHeader))) {
        if (typeof value === 'string') this.values.set(name, value);
      }
    }
  }

  static fromRequest(request: Request): CookieJar {
    return new CookieJar(request.headers.get('cookie'));
  }

  get(name: string): string | undefined {
    return this.values.get(name);
  }

  getAll(): { name: string; value: string }[] {
    return [...this.values].map(([name, value]) => ({ name, value }));
  }

  set(name: string, value: string, options: SerializeOptions = {}): void {
    const removing = value === '' || options.maxAge === 0;
    if (removing) this.values.delete(name);
    else this.values.set(name, value);
    this.pending.set(name, { name, value, options: { path: '/', ...options } });
  }

  setAll(cookies: CookieToSet[], headers: Record<string, string> = {}): void {
    for (const c of cookies) this.set(c.name, c.value, c.options);
    Object.assign(this.extraHeaders, headers);
  }

  /** Cookies written during this request, in write order. */
  get written(): CookieToSet[] {
    return [...this.pending.values()];
  }

  applyTo(headers: Headers): void {
    for (const c of this.pending.values()) {
      headers.append('set-cookie', serialize(c.name, c.value, c.options));
    }
    for (const [key, value] of Object.entries(this.extraHeaders)) headers.set(key, value);
  }
}
