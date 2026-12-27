import { getServerEnv, type ServerEnv } from '@zuilt/config';
import { createLogger, type Logger } from '@zuilt/logger';

/** Process-wide runtime singletons for the backend API. */

let logger: Logger | undefined;

export function serverEnv(): ServerEnv {
  return getServerEnv();
}

export function serverLogger(): Logger {
  if (!logger) {
    let level: ServerEnv['LOG_LEVEL'] = 'info';
    try {
      level = getServerEnv().LOG_LEVEL;
    } catch {
      // Env invalid: still log (at info) so the validation error itself is visible.
    }
    logger = createLogger({ level, bindings: { service: 'api' } });
  }
  return logger;
}
