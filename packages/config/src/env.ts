import { z } from 'zod';
import { ConfigError } from '@zuilt/errors';

/**
 * Environment schema for every ZUILT process (web server, worker, scripts).
 *
 * Rules:
 *  - Empty strings are treated as "not set" so a copied .env.example validates.
 *  - Values are NEVER included in error messages — only variable names and rules.
 *  - Secrets are server-only; a secret-looking NEXT_PUBLIC_* variable is rejected.
 *  - Variables needed by later milestones are optional now and become required
 *    in the milestone that first uses them (see docs/deferred.md).
 */

export const APP_ENVS = ['development', 'test', 'staging', 'production'] as const;
export type AppEnv = (typeof APP_ENVS)[number];

export const AI_PROVIDERS = ['gemini'] as const;
export type AiProviderName = (typeof AI_PROVIDERS)[number];

const LOG_LEVELS = ['trace', 'debug', 'info', 'warn', 'error', 'fatal', 'silent'] as const;

const httpUrl = (name: string) =>
  z.string().refine((v) => {
    try {
      const u = new URL(v);
      return u.protocol === 'http:' || u.protocol === 'https:';
    } catch {
      return false;
    }
  }, `${name} must be an http(s) URL`);

const postgresUrl = z.string().refine((v) => {
  try {
    const u = new URL(v);
    return (u.protocol === 'postgres:' || u.protocol === 'postgresql:') && u.hostname.length > 0;
  } catch {
    return false;
  }
}, 'DATABASE_URL must be a postgres:// or postgresql:// connection URL');

const int = (name: string, min: number, max: number) =>
  z.coerce
    .number({ error: `${name} must be a number` })
    .int(`${name} must be an integer`)
    .min(min, `${name} must be >= ${min}`)
    .max(max, `${name} must be <= ${max}`);

export const serverEnvSchema = z
  .object({
    APP_ENV: z
      .enum(APP_ENVS, { error: `APP_ENV must be one of: ${APP_ENVS.join(', ')}` })
      .default('development'),
    APP_URL: httpUrl('APP_URL').default('http://localhost:3000'),
    LOG_LEVEL: z
      .enum(LOG_LEVELS, { error: `LOG_LEVEL must be one of: ${LOG_LEVELS.join(', ')}` })
      .default('info'),

    // Database (Supabase Postgres). Optional outside production so the app can boot
    // and report "database not configured" on /api/health.
    DATABASE_URL: postgresUrl.optional(),
    DATABASE_SSL: z
      .enum(['disable', 'prefer', 'require'], {
        error: 'DATABASE_SSL must be one of: disable, prefer, require',
      })
      .default('prefer'),
    DATABASE_POOL_MAX: int('DATABASE_POOL_MAX', 1, 100).default(5),
    HEALTH_DB_TIMEOUT_MS: int('HEALTH_DB_TIMEOUT_MS', 100, 30_000).default(2_000),

    // Supabase project. M2 uses the URL + anon key for Supabase Auth (required in
    // production). The service-role key is server-only and unused until a milestone
    // needs privileged admin operations.
    NEXT_PUBLIC_SUPABASE_URL: httpUrl('NEXT_PUBLIC_SUPABASE_URL').optional(),
    NEXT_PUBLIC_SUPABASE_ANON_KEY: z
      .string()
      .min(20, 'NEXT_PUBLIC_SUPABASE_ANON_KEY looks too short')
      .optional(),
    SUPABASE_SERVICE_ROLE_KEY: z
      .string()
      .min(20, 'SUPABASE_SERVICE_ROLE_KEY looks too short')
      .optional(),

    // AI provider. Gemini is the only provider; there is no fallback provider.
    AI_PROVIDER: z
      .enum(AI_PROVIDERS, { error: `AI_PROVIDER must be one of: ${AI_PROVIDERS.join(', ')}` })
      .default('gemini'),
    GEMINI_API_KEY: z.string().min(10, 'GEMINI_API_KEY looks too short').optional(),
    GEMINI_MODEL: z.string().min(1).default('gemini-2.5-flash'),

    // M4: portfolio pages are fetched through Firecrawl. Optional: without it the
    // portfolio fetch reports "not configured" honestly instead of guessing.
    FIRECRAWL_API_KEY: z.string().min(10, 'FIRECRAWL_API_KEY looks too short').optional(),
    FIRECRAWL_API_URL: httpUrl('FIRECRAWL_API_URL').default('https://api.firecrawl.dev'),

    // M8: opportunity discovery searches the web through Serper. Optional: without it
    // discovery reports "search not configured" and never invents listings.
    SERPER_API_KEY: z.string().min(10, 'SERPER_API_KEY looks too short').optional(),
    SERPER_API_URL: httpUrl('SERPER_API_URL').default('https://google.serper.dev'),

    // Worker (durable queue arrives in M10; these only shape the skeleton loop now).
    WORKER_POLL_INTERVAL_MS: int('WORKER_POLL_INTERVAL_MS', 250, 600_000).default(5_000),
    WORKER_CONCURRENCY: int('WORKER_CONCURRENCY', 1, 64).default(2),
    WORKER_SHUTDOWN_TIMEOUT_MS: int('WORKER_SHUTDOWN_TIMEOUT_MS', 1_000, 300_000).default(30_000),
  })
  .superRefine((env, ctx) => {
    if (env.APP_ENV === 'production') {
      if (!env.DATABASE_URL) {
        ctx.addIssue({
          code: 'custom',
          path: ['DATABASE_URL'],
          message: 'DATABASE_URL is required when APP_ENV=production',
        });
      }
      if (env.DATABASE_URL && env.DATABASE_SSL === 'disable') {
        ctx.addIssue({
          code: 'custom',
          path: ['DATABASE_SSL'],
          message: 'DATABASE_SSL=disable is not allowed when APP_ENV=production',
        });
      }
      // M2: sign-in needs Supabase Auth. The service-role key stays optional: no M2
      // code path uses it (least privilege), see docs/architecture.md.
      for (const key of ['NEXT_PUBLIC_SUPABASE_URL', 'NEXT_PUBLIC_SUPABASE_ANON_KEY'] as const) {
        if (!env[key]) {
          ctx.addIssue({
            code: 'custom',
            path: [key],
            message: `${key} is required when APP_ENV=production`,
          });
        }
      }
      if (env.APP_URL.startsWith('http://')) {
        ctx.addIssue({
          code: 'custom',
          path: ['APP_URL'],
          message: 'APP_URL must use https when APP_ENV=production',
        });
      }
    }
  });

export type ServerEnv = z.infer<typeof serverEnvSchema>;

/** Variables that are safe to expose to the browser bundle. */
export const publicEnvSchema = z.object({
  NEXT_PUBLIC_SUPABASE_URL: httpUrl('NEXT_PUBLIC_SUPABASE_URL').optional(),
  NEXT_PUBLIC_SUPABASE_ANON_KEY: z
    .string()
    .min(20, 'NEXT_PUBLIC_SUPABASE_ANON_KEY looks too short')
    .optional(),
});
export type PublicEnv = z.infer<typeof publicEnvSchema>;

/** NEXT_PUBLIC_* names that would leak a secret into the browser bundle. */
const FORBIDDEN_PUBLIC =
  /^NEXT_PUBLIC_.*(SERVICE_ROLE|SECRET|PRIVATE|PASSWORD|GEMINI|FIRECRAWL|SERPER|API_KEY|DATABASE)/i;
const ALLOWED_PUBLIC = new Set(['NEXT_PUBLIC_SUPABASE_URL', 'NEXT_PUBLIC_SUPABASE_ANON_KEY']);

export interface EnvIssue {
  variable: string;
  message: string;
}

export class EnvValidationError extends ConfigError {
  readonly issues: EnvIssue[];

  constructor(issues: EnvIssue[]) {
    const lines = issues.map((i) => `  - ${i.variable}: ${i.message}`).join('\n');
    super(
      `Invalid environment configuration:\n${lines}\nSee .env.example for every supported variable.`,
      {
        details: issues.map((i) => ({ ...i })),
      },
    );
    this.name = 'EnvValidationError';
    this.issues = issues;
  }
}

export type EnvSource = Record<string, string | undefined>;

function normalise(source: EnvSource): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined) continue;
    const trimmed = value.trim();
    if (trimmed === '') continue;
    out[key] = trimmed;
  }
  return out;
}

function leakedPublicSecrets(source: Record<string, string>): EnvIssue[] {
  return Object.keys(source)
    .filter((key) => FORBIDDEN_PUBLIC.test(key) && !ALLOWED_PUBLIC.has(key))
    .map((key) => ({
      variable: key,
      message:
        'secret-looking variables must not use the NEXT_PUBLIC_ prefix (it would be shipped to browsers)',
    }));
}

function toIssues(error: z.ZodError): EnvIssue[] {
  return error.issues.map((issue) => ({
    variable: issue.path.map(String).join('.') || '(root)',
    message: issue.message,
  }));
}

/** Parse and validate server env. Pure: pass a source for tests. Throws EnvValidationError. */
/**
 * Vercel's Supabase integration provides the pooled connection as POSTGRES_URL.
 * When DATABASE_URL is not set, use it, dropping integration-only query params
 * (TLS is controlled by DATABASE_SSL).
 */
export function withDatabaseUrlFallback(env: Record<string, string>): Record<string, string> {
  if (env.DATABASE_URL || !env.POSTGRES_URL) return env;
  try {
    const u = new URL(env.POSTGRES_URL);
    u.search = '';
    return { ...env, DATABASE_URL: u.toString() };
  } catch {
    return { ...env, DATABASE_URL: env.POSTGRES_URL };
  }
}

export function loadServerEnv(source: EnvSource = process.env): ServerEnv {
  const normalised = withDatabaseUrlFallback(normalise(source));
  const issues = leakedPublicSecrets(normalised);
  const result = serverEnvSchema.safeParse(normalised);
  if (!result.success) issues.push(...toIssues(result.error));
  if (issues.length > 0) throw new EnvValidationError(issues);
  return result.data as ServerEnv;
}

/** Parse only browser-safe variables. */
export function loadPublicEnv(source: EnvSource = process.env): PublicEnv {
  const result = publicEnvSchema.safeParse(normalise(source));
  if (!result.success) throw new EnvValidationError(toIssues(result.error));
  return result.data;
}

let cached: ServerEnv | undefined;

/** Memoised server env for the running process. Validates on first call. */
export function getServerEnv(): ServerEnv {
  cached ??= loadServerEnv(process.env);
  return cached;
}

/** Test helper: forget the memoised env. */
export function resetServerEnvCache(): void {
  cached = undefined;
}

export function isDatabaseConfigured(env: ServerEnv): env is ServerEnv & { DATABASE_URL: string } {
  return typeof env.DATABASE_URL === 'string' && env.DATABASE_URL.length > 0;
}

/** Which integrations have the configuration they need. Booleans only — never values. */
export function configurationStatus(env: ServerEnv) {
  return {
    database: isDatabaseConfigured(env),
    supabase: Boolean(env.NEXT_PUBLIC_SUPABASE_URL && env.NEXT_PUBLIC_SUPABASE_ANON_KEY),
    supabaseServiceRole: Boolean(env.SUPABASE_SERVICE_ROLE_KEY),
    ai: env.AI_PROVIDER === 'gemini' ? Boolean(env.GEMINI_API_KEY) : false,
    portfolioFetch: Boolean(env.FIRECRAWL_API_KEY),
    opportunitySearch: Boolean(env.SERPER_API_KEY),
  };
}
