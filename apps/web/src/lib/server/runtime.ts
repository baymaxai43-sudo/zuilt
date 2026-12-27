import 'server-only';
import { getWebEnv, type WebEnv } from '@zuilt/config';
import { createLogger, type Logger } from '@zuilt/logger';

/**
 * Server-only runtime singletons for the web app.
 * Importing this from a Client Component fails the build (`server-only`).
 *
 * The web app has no database connection and no provider keys: data comes from the
 * backend API (NEXT_PUBLIC_API_URL) on Rumpty, called with the user's access token.
 */

let logger: Logger | undefined;

export function webEnv(): WebEnv {
  return getWebEnv();
}

export function serverLogger(): Logger {
  if (!logger) {
    let level: WebEnv['LOG_LEVEL'] = 'info';
    try {
      level = getWebEnv().LOG_LEVEL;
    } catch {
      // Env invalid: still log (at info) so the validation error itself is visible.
    }
    logger = createLogger({ level, bindings: { service: 'web' } });
  }
  return logger;
}
