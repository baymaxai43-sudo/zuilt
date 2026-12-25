/**
 * Secret redaction for structured logs.
 *
 * Two layers:
 *  1. Key-based: any property whose name looks sensitive is replaced wholesale.
 *  2. Value-based: strings are scanned for well-known secret shapes (JWTs, bearer
 *     tokens, credentials embedded in connection URLs, provider API keys) and those
 *     substrings are masked, even under innocuous keys or inside messages.
 */

export const REDACTED = '[REDACTED]';

const SENSITIVE_KEY_PATTERNS: RegExp[] = [
  /pass(word|wd|phrase)?$/i,
  /secret/i,
  /token/i,
  /api[-_]?key/i,
  /^key$/i,
  /private[-_]?key/i,
  /service[-_]?role/i,
  /authorization/i,
  /^auth$/i,
  /cookie/i,
  /session/i,
  /credential/i,
  /^dsn$/i,
  /database[-_]?url/i,
  /connection[-_]?string/i,
  /signature/i,
  /^otp$/i,
  /card[-_]?number/i,
  /^cvv$/i,
  /^ssn$/i,
];

export function isSensitiveKey(key: string): boolean {
  return SENSITIVE_KEY_PATTERNS.some((pattern) => pattern.test(key));
}

interface ValuePattern {
  pattern: RegExp;
  replace: string | ((substring: string, ...args: string[]) => string);
}

const VALUE_PATTERNS: ValuePattern[] = [
  // user:password@ in URLs (postgres://, https://, redis:// ...)
  {
    pattern: /([a-z][a-z0-9+.-]*:\/\/)([^:@/\s]+):([^@/\s]+)@/gi,
    replace: (_m, scheme: string, user: string) => `${scheme}${user}:${REDACTED}@`,
  },
  // Authorization: Bearer xxx / Basic xxx
  { pattern: /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/g, replace: `$1 ${REDACTED}` },
  // JWTs (Supabase anon/service keys are JWTs)
  { pattern: /\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\b/g, replace: REDACTED },
  // Google API keys
  { pattern: /\bAIza[0-9A-Za-z_-]{30,}\b/g, replace: REDACTED },
  // Generic sk-/pk-/rk- style keys and Supabase sb_secret_/sb_publishable_ keys
  { pattern: /\b(?:sk|rk|pk)[-_](?:live|test|proj)?[-_]?[A-Za-z0-9]{16,}\b/g, replace: REDACTED },
  { pattern: /\bsb_(?:secret|publishable)_[A-Za-z0-9_-]{10,}\b/g, replace: REDACTED },
  // GitHub tokens
  { pattern: /\b(?:ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{20,}\b/g, replace: REDACTED },
  // key=value / key: value pairs inside free text
  {
    pattern:
      /\b((?:password|passwd|secret|token|api[-_]?key|access[-_]?key|client[-_]?secret)\s*[=:]\s*)("[^"]*"|'[^']*'|[^\s,;&]+)/gi,
    replace: `$1${REDACTED}`,
  },
];

export function redactString(value: string): string {
  let out = value;
  for (const { pattern, replace } of VALUE_PATTERNS) {
    pattern.lastIndex = 0;
    out = out.replace(pattern, replace as (substring: string, ...args: unknown[]) => string);
  }
  return out;
}

const MAX_DEPTH = 8;

export function serializeError(
  error: Error,
  seen: WeakSet<object>,
  depth: number,
): Record<string, unknown> {
  const out: Record<string, unknown> = {
    name: error.name,
    message: redactString(error.message),
  };
  if (error.stack) out.stack = redactString(error.stack);
  const withCode = error as Error & { code?: unknown };
  if (withCode.code !== undefined) out.code = redact(withCode.code, seen, depth + 1);
  if (error.cause !== undefined) out.cause = redact(error.cause, seen, depth + 1);
  return out;
}

/** Deeply redact a value for logging. Never mutates the input. Handles cycles. */
export function redact(value: unknown, seen: WeakSet<object> = new WeakSet(), depth = 0): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return redactString(value);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'function' || typeof value === 'symbol') return undefined;
  if (depth >= MAX_DEPTH) return '[Truncated]';

  const obj = value as object;
  if (seen.has(obj)) return '[Circular]';
  seen.add(obj);

  if (value instanceof Error) return serializeError(value, seen, depth);
  if (value instanceof Date) return value.toISOString();
  if (value instanceof URL) return redactString(value.toString());
  if (Array.isArray(value)) return value.map((item) => redact(item, seen, depth + 1));
  if (value instanceof Map) {
    return redact(Object.fromEntries(value), seen, depth + 1);
  }

  const out: Record<string, unknown> = {};
  for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
    out[key] =
      isSensitiveKey(key) && inner !== undefined && inner !== null
        ? REDACTED
        : redact(inner, seen, depth + 1);
  }
  return out;
}
