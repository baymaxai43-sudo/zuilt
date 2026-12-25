/**
 * Runs once when the Next.js server starts. Node-only work lives in
 * instrumentation-node.ts so the Edge bundle never sees Node APIs.
 */
export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    const { validateEnvironmentAtBoot } = await import('./instrumentation-node');
    validateEnvironmentAtBoot();
  }
}
