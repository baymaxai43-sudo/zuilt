export type DatabaseCheck =
  | { status: 'up'; latencyMs: number; migration: string | null }
  | { status: 'down'; latencyMs: number; reason: 'timeout' | 'error' }
  | { status: 'not_configured' };

export interface DatabaseProbe {
  /** Resolve when the database answers a trivial query. */
  ping(): Promise<void>;
  /** Latest applied migration version, or null when none/unknown. */
  latestMigration(): Promise<string | null>;
}

class ProbeTimeout extends Error {}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new ProbeTimeout()), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Readiness check. Never throws and never returns error text (which can contain
 * host names or credentials); callers log the failure themselves via `onError`.
 */
export async function checkDatabase(
  probe: DatabaseProbe | null,
  options: { timeoutMs: number; onError?: (error: unknown) => void; now?: () => number },
): Promise<DatabaseCheck> {
  if (!probe) return { status: 'not_configured' };
  const now = options.now ?? (() => performance.now());
  const started = now();
  try {
    await withTimeout(probe.ping(), options.timeoutMs);
    let migration: string | null = null;
    try {
      migration = await withTimeout(probe.latestMigration(), options.timeoutMs);
    } catch (error) {
      // Not fatal: the DB is reachable even if the migrations table is not readable.
      options.onError?.(error);
    }
    return { status: 'up', latencyMs: Math.round(now() - started), migration };
  } catch (error) {
    options.onError?.(error);
    return {
      status: 'down',
      latencyMs: Math.round(now() - started),
      reason: error instanceof ProbeTimeout ? 'timeout' : 'error',
    };
  }
}
