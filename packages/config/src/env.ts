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

/** An exact browser origin: scheme + host (+ port), no path, no trailing slash. */
export function isExactOrigin(value: string): boolean {
  try {
    const u = new URL(value);
    return (u.protocol === 'http:' || u.protocol === 'https:') && u.origin === value;
  } catch {
    return false;
  }
}

/** Split a comma-separated origin list (empty entries ignored). */
export function parseOriginList(value: string | undefined): string[] {
  if (!value) return [];
  return value
    .split(',')
    .map((v) => v.trim())
    .filter((v) => v.length > 0);
}

const originList = z
  .string()
  .refine(
    (v) => parseOriginList(v).length > 0 && parseOriginList(v).every(isExactOrigin),
    'CORS_ALLOWED_ORIGINS must be a comma-separated list of exact origins, e.g. https://app.example.com (no path, no trailing slash)',
  );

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

    // M10: Gmail (send-only, scope gmail.send) through Google OAuth, on the backend (Rumpty).
    // All optional and validated by gmailConfiguration() instead of here: when any is missing
    // or malformed the Gmail integration reports "not configured" and everything else keeps
    // working. GOOGLE_OAUTH_REDIRECT_URI must be the backend's /api/integrations/gmail/callback.
    // ENCRYPTION_KEY: 32 random bytes, base64 (openssl rand -base64 32); encrypts OAuth tokens
    // at rest (AES-256-GCM). Changing it makes stored tokens unreadable (members reconnect).
    GOOGLE_CLIENT_ID: z.string().optional(),
    GOOGLE_CLIENT_SECRET: z.string().optional(),
    GOOGLE_OAUTH_REDIRECT_URI: z.string().optional(),
    ENCRYPTION_KEY: z.string().optional(),

    // Backend API (Rumpty). Browser origins allowed to call it; required in production.
    // Outside production it defaults to http://localhost:3000 (the web dev server).
    CORS_ALLOWED_ORIGINS: originList.optional(),
    // Port the backend API listens on (Rumpty sets PORT). Default: 4000.
    PORT: int('PORT', 1, 65_535).default(4_000),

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
      if (!env.CORS_ALLOWED_ORIGINS) {
        ctx.addIssue({
          code: 'custom',
          path: ['CORS_ALLOWED_ORIGINS'],
          message: 'CORS_ALLOWED_ORIGINS is required when APP_ENV=production',
        });
      } else if (parseOriginList(env.CORS_ALLOWED_ORIGINS).some((o) => !o.startsWith('https://'))) {
        ctx.addIssue({
          code: 'custom',
          path: ['CORS_ALLOWED_ORIGINS'],
          message: 'CORS_ALLOWED_ORIGINS must list https origins when APP_ENV=production',
        });
      }
    }
  });

export type ServerEnv = z.infer<typeof serverEnvSchema>;

/** Origins the backend API accepts browser requests from. */
export const DEFAULT_DEV_CORS_ORIGINS = ['http://localhost:3000'] as const;

export function corsAllowedOrigins(env: ServerEnv): string[] {
  const listed = parseOriginList(env.CORS_ALLOWED_ORIGINS);
  if (listed.length > 0) return listed;
  return env.APP_ENV === 'production' ? [] : [...DEFAULT_DEV_CORS_ORIGINS];
}

/**
 * Environment of the web app (Next.js on Vercel). The web app holds no database
 * connection and no provider keys: every data call goes to the backend API at
 * NEXT_PUBLIC_API_URL with the user's Supabase access token.
 */
export const webEnvSchema = z
  .object({
    APP_ENV: z
      .enum(APP_ENVS, { error: `APP_ENV must be one of: ${APP_ENVS.join(', ')}` })
      .default('development'),
    APP_URL: httpUrl('APP_URL').default('http://localhost:3000'),
    LOG_LEVEL: z
      .enum(LOG_LEVELS, { error: `LOG_LEVEL must be one of: ${LOG_LEVELS.join(', ')}` })
      .default('info'),
    // Base URL of the backend API on Rumpty (no trailing path). Default: http://localhost:4000
    NEXT_PUBLIC_API_URL: httpUrl('NEXT_PUBLIC_API_URL').default('http://localhost:4000'),
    NEXT_PUBLIC_SUPABASE_URL: httpUrl('NEXT_PUBLIC_SUPABASE_URL').optional(),
    NEXT_PUBLIC_SUPABASE_ANON_KEY: z
      .string()
      .min(20, 'NEXT_PUBLIC_SUPABASE_ANON_KEY looks too short')
      .optional(),
  })
  .superRefine((env, ctx) => {
    if (env.APP_ENV !== 'production') return;
    for (const key of ['NEXT_PUBLIC_SUPABASE_URL', 'NEXT_PUBLIC_SUPABASE_ANON_KEY'] as const) {
      if (!env[key]) {
        ctx.addIssue({
          code: 'custom',
          path: [key],
          message: `${key} is required when APP_ENV=production`,
        });
      }
    }
    for (const key of ['APP_URL', 'NEXT_PUBLIC_API_URL'] as const) {
      if (!env[key].startsWith('https://')) {
        ctx.addIssue({
          code: 'custom',
          path: [key],
          message: `${key} must use https when APP_ENV=production`,
        });
      }
    }
  });

export type WebEnv = z.infer<typeof webEnvSchema>;

/** Variables that are safe to expose to the browser bundle. */
export const publicEnvSchema = z.object({
  NEXT_PUBLIC_API_URL: httpUrl('NEXT_PUBLIC_API_URL').optional(),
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
const ALLOWED_PUBLIC = new Set([
  'NEXT_PUBLIC_SUPABASE_URL',
  'NEXT_PUBLIC_SUPABASE_ANON_KEY',
  'NEXT_PUBLIC_API_URL',
]);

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
export function loadServerEnv(source: EnvSource = process.env): ServerEnv {
  const normalised = normalise(source);
  const issues = leakedPublicSecrets(normalised);
  const result = serverEnvSchema.safeParse(normalised);
  if (!result.success) issues.push(...toIssues(result.error));
  if (issues.length > 0) throw new EnvValidationError(issues);
  return result.data as ServerEnv;
}

/** Parse and validate the web app's env. Pure: pass a source for tests. Throws EnvValidationError. */
export function loadWebEnv(source: EnvSource = process.env): WebEnv {
  const normalised = normalise(source);
  const issues = leakedPublicSecrets(normalised);
  const result = webEnvSchema.safeParse(normalised);
  if (!result.success) issues.push(...toIssues(result.error));
  if (issues.length > 0) throw new EnvValidationError(issues);
  return result.data as WebEnv;
}

let cachedWeb: WebEnv | undefined;

/** Memoised web env for the running Next.js process. Validates on first call. */
export function getWebEnv(): WebEnv {
  cachedWeb ??= loadWebEnv(process.env);
  return cachedWeb;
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
  cachedWeb = undefined;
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
    corsOrigins: Boolean(env.CORS_ALLOWED_ORIGINS),
    gmail: gmailConfiguration(env).status === 'configured',
  };
}

export const GMAIL_ENV_VARS = [
  'GOOGLE_CLIENT_ID',
  'GOOGLE_CLIENT_SECRET',
  'GOOGLE_OAUTH_REDIRECT_URI',
  'ENCRYPTION_KEY',
] as const;
export type GmailEnvVar = (typeof GMAIL_ENV_VARS)[number];

/** Path of the Gmail OAuth callback on the backend API (GOOGLE_OAUTH_REDIRECT_URI ends with it). */
export const GMAIL_OAUTH_CALLBACK_PATH = '/api/integrations/gmail/callback';

export type GmailConfiguration =
  | {
      status: 'configured';
      clientId: string;
      clientSecret: string;
      redirectUri: string;
      /** The decoded 32-byte key. Never log it. */
      encryptionKey: Buffer;
    }
  | { status: 'not_configured'; missing: GmailEnvVar[] }
  | { status: 'invalid'; invalid: { variable: GmailEnvVar; message: string }[] };

/** Decode ENCRYPTION_KEY: standard or url-safe base64 of exactly 32 bytes; null otherwise. */
export function decodeEncryptionKey(value: string | undefined): Buffer | null {
  if (!value) return null;
  const v = value.trim();
  if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(v)) return null;
  const buf = Buffer.from(v.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
  return buf.length === 32 ? buf : null;
}

/**
 * Whether the Gmail integration can run, from the four M10 variables. Names only in the
 * result — never values. Missing → not_configured; present but unusable → invalid (also shown
 * as "not configured" to members, and logged for the operator).
 */
export function gmailConfiguration(env: ServerEnv): GmailConfiguration {
  const missing = GMAIL_ENV_VARS.filter((k) => !env[k]);
  if (missing.length > 0) return { status: 'not_configured', missing };
  const invalid: { variable: GmailEnvVar; message: string }[] = [];
  const key = decodeEncryptionKey(env.ENCRYPTION_KEY);
  if (!key) {
    invalid.push({ variable: 'ENCRYPTION_KEY', message: 'must be 32 bytes, base64-encoded' });
  }
  let redirect: URL | null = null;
  try {
    redirect = new URL(env.GOOGLE_OAUTH_REDIRECT_URI!);
  } catch {
    redirect = null;
  }
  if (
    !redirect ||
    !(
      redirect.protocol === 'https:' ||
      (redirect.protocol === 'http:' && env.APP_ENV !== 'production')
    ) ||
    redirect.search !== '' ||
    redirect.hash !== ''
  ) {
    invalid.push({
      variable: 'GOOGLE_OAUTH_REDIRECT_URI',
      message: 'must be an https URL (http only outside production) with no query or fragment',
    });
  } else if (redirect.pathname !== GMAIL_OAUTH_CALLBACK_PATH) {
    invalid.push({
      variable: 'GOOGLE_OAUTH_REDIRECT_URI',
      message: `must end with ${GMAIL_OAUTH_CALLBACK_PATH}`,
    });
  }
  if (!/^[A-Za-z0-9._-]{8,200}$/.test(env.GOOGLE_CLIENT_ID!)) {
    invalid.push({
      variable: 'GOOGLE_CLIENT_ID',
      message: 'does not look like an OAuth client id',
    });
  }
  if (env.GOOGLE_CLIENT_SECRET!.length < 8 || /\s/.test(env.GOOGLE_CLIENT_SECRET!)) {
    invalid.push({
      variable: 'GOOGLE_CLIENT_SECRET',
      message: 'does not look like an OAuth client secret',
    });
  }
  if (invalid.length > 0) return { status: 'invalid', invalid };
  return {
    status: 'configured',
    clientId: env.GOOGLE_CLIENT_ID!,
    clientSecret: env.GOOGLE_CLIENT_SECRET!,
    redirectUri: redirect!.toString(),
    encryptionKey: key!,
  };
}

/** One startup log line about Gmail: names and booleans only, never values. */
export interface GmailStartupReport {
  level: 'info' | 'warn';
  message: string;
  configured: boolean;
  /** Variables that are not set (only when some, but not all, are set). */
  missing?: GmailEnvVar[];
  /** `VARIABLE: problem` for each unusable variable. */
  problems?: string[];
}

/**
 * What the backend logs about Gmail when it starts. Never throws: a partial or malformed
 * configuration is reported as "not configured" with the variables to fix, and the rest of
 * the service keeps running.
 */
export function gmailStartupReport(env: ServerEnv): GmailStartupReport {
  const config = gmailConfiguration(env);
  if (config.status === 'not_configured') {
    if (config.missing.length === GMAIL_ENV_VARS.length) {
      return {
        level: 'info',
        message: 'gmail sending not configured (no Google OAuth variables set)',
        configured: false,
      };
    }
    return {
      level: 'warn',
      message: `gmail sending not configured: partial configuration, missing ${config.missing.join(', ')}`,
      configured: false,
      missing: config.missing,
    };
  }
  if (config.status === 'invalid') {
    const problems = config.invalid.map((i) => `${i.variable} ${i.message}`);
    return {
      level: 'warn',
      message: `gmail sending not configured: ${problems.join('; ')}`,
      configured: false,
      problems,
    };
  }
  // Configured. The callback sends the member back to APP_URL (the web app on Vercel):
  // flag the two mistakes that would strand them on the backend or on localhost.
  const problems: string[] = [];
  const appUrl = new URL(env.APP_URL);
  if (appUrl.host === new URL(config.redirectUri).host) {
    problems.push(
      'APP_URL points at the backend; it must be the web app URL (members return there after connecting Gmail)',
    );
  } else if (
    /^(localhost|127\.0\.0\.1|\[::1\])$/.test(appUrl.hostname) &&
    !/^(localhost|127\.0\.0\.1|\[::1\])$/.test(new URL(config.redirectUri).hostname)
  ) {
    problems.push(
      'APP_URL is localhost while GOOGLE_OAUTH_REDIRECT_URI is public; set APP_URL to the web app URL',
    );
  }
  if (problems.length > 0) {
    return {
      level: 'warn',
      message: `gmail sending configured, but ${problems.join('; ')}`,
      configured: true,
      problems,
    };
  }
  return { level: 'info', message: 'gmail sending configured', configured: true };
}
