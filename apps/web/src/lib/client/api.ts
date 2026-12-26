/**
 * Browser-side helper for calling ZUILT API routes. Always JSON, same-origin,
 * cookies included. Returns the envelope so forms can show field errors.
 */

export interface ApiFailure {
  ok: false;
  error: {
    code: string;
    message: string;
    details?: unknown;
  };
}

export type ApiResponse<T> = { ok: true; data: T } | ApiFailure;

export async function api<T>(
  path: string,
  init: { method?: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE'; body?: unknown } = {},
): Promise<ApiResponse<T>> {
  try {
    const res = await fetch(path, {
      method: init.method ?? (init.body === undefined ? 'GET' : 'POST'),
      credentials: 'same-origin',
      headers: init.body === undefined ? {} : { 'content-type': 'application/json' },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    });
    const json = (await res.json()) as ApiResponse<T>;
    return json;
  } catch {
    return {
      ok: false,
      error: { code: 'NETWORK_ERROR', message: 'Could not reach ZUILT. Check your connection.' },
    };
  }
}

/** First validation message for a field, from a VALIDATION_ERROR envelope. */
export function fieldError(failure: ApiFailure | null, field: string): string | undefined {
  if (!failure || failure.error.code !== 'VALIDATION_ERROR') return undefined;
  const details = failure.error.details;
  if (!Array.isArray(details)) return undefined;
  const hit = details.find(
    (d): d is { path: string; message: string } =>
      typeof d === 'object' && d !== null && (d as { path?: unknown }).path === field,
  );
  return hit?.message;
}
