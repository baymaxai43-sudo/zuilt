import { EnvValidationError, getServerEnv } from '@zuilt/config';
import { serverLogger } from '@/lib/server/runtime';

/**
 * Validate the environment so a misconfigured deployment fails fast at boot with a
 * clear list of variable names (never values), instead of failing on first request.
 */
export function validateEnvironmentAtBoot(): void {
  try {
    const env = getServerEnv();
    serverLogger().info('server starting', { appEnv: env.APP_ENV, aiProvider: env.AI_PROVIDER });
  } catch (error) {
    if (error instanceof EnvValidationError) {
      serverLogger().fatal(error.message);
      // `next start` would otherwise keep serving 500s. Exit so the platform marks the
      // deploy as failed. In `next dev` keep the process alive for the error overlay.
      if (process.env.NODE_ENV === 'production') process.exit(1);
    }
    throw error;
  }
}
