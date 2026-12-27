import { describe, expect, it } from 'vitest';
import { ConfigError, isAppError } from '@zuilt/errors';
import {
  configurationStatus,
  EnvValidationError,
  isDatabaseConfigured,
  loadPublicEnv,
  loadServerEnv,
} from './env';

const FAKE_DB = 'postgres://zuilt:not-a-real-password@localhost:5432/zuilt';

function expectEnvError(fn: () => unknown): EnvValidationError {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(EnvValidationError);
    return error as EnvValidationError;
  }
  throw new Error('expected EnvValidationError');
}

describe('loadServerEnv', () => {
  it('applies safe defaults for an empty development environment', () => {
    const env = loadServerEnv({});
    expect(env.APP_ENV).toBe('development');
    expect(env.APP_URL).toBe('http://localhost:3000');
    expect(env.LOG_LEVEL).toBe('info');
    expect(env.AI_PROVIDER).toBe('gemini');
    expect(env.DATABASE_URL).toBeUndefined();
    expect(env.DATABASE_POOL_MAX).toBe(5);
    expect(isDatabaseConfigured(env)).toBe(false);
  });

  it('treats empty strings (a copied .env.example) as unset', () => {
    const env = loadServerEnv({ DATABASE_URL: '', GEMINI_API_KEY: '   ', APP_ENV: '' });
    expect(env.DATABASE_URL).toBeUndefined();
    expect(env.GEMINI_API_KEY).toBeUndefined();
    expect(env.APP_ENV).toBe('development');
  });

  it('coerces numeric variables', () => {
    const env = loadServerEnv({ DATABASE_POOL_MAX: '10', WORKER_CONCURRENCY: '4' });
    expect(env.DATABASE_POOL_MAX).toBe(10);
    expect(env.WORKER_CONCURRENCY).toBe(4);
  });

  it('accepts a valid database URL', () => {
    const env = loadServerEnv({ DATABASE_URL: FAKE_DB });
    expect(isDatabaseConfigured(env)).toBe(true);
  });

  it('reports every invalid variable by name in one error', () => {
    const error = expectEnvError(() =>
      loadServerEnv({
        APP_ENV: 'prod',
        DATABASE_URL: 'mysql://nope',
        LOG_LEVEL: 'loud',
        DATABASE_POOL_MAX: 'many',
        AI_PROVIDER: 'other',
      }),
    );
    const vars = error.issues.map((i) => i.variable).sort();
    expect(vars).toEqual([
      'AI_PROVIDER',
      'APP_ENV',
      'DATABASE_POOL_MAX',
      'DATABASE_URL',
      'LOG_LEVEL',
    ]);
    expect(error.message).toContain('Invalid environment configuration');
    expect(error.message).toContain('.env.example');
  });

  it('never includes variable values in the error message', () => {
    const secretLooking = 'postgresx://user:SuperSecretValue123@host/db';
    const error = expectEnvError(() =>
      loadServerEnv({ DATABASE_URL: secretLooking, GEMINI_API_KEY: 'Zq9xK' }),
    );
    expect(error.message).not.toContain('SuperSecretValue123');
    expect(error.message).not.toContain('Zq9xK');
    expect(JSON.stringify(error.details)).not.toContain('SuperSecretValue123');
  });

  it('is a non-exposed CONFIG_ERROR app error', () => {
    const error = expectEnvError(() => loadServerEnv({ APP_ENV: 'nope' }));
    expect(isAppError(error)).toBe(true);
    expect(error).toBeInstanceOf(ConfigError);
    expect(error.code).toBe('CONFIG_ERROR');
    expect(error.expose).toBe(false);
  });

  const PROD_SUPABASE = {
    NEXT_PUBLIC_SUPABASE_URL: 'https://project.example.test',
    NEXT_PUBLIC_SUPABASE_ANON_KEY: 'anon-key-placeholder-for-tests',
  };

  it('requires DATABASE_URL, Supabase Auth, TLS and https in production', () => {
    const error = expectEnvError(() =>
      loadServerEnv({ APP_ENV: 'production', APP_URL: 'http://zuilt.example' }),
    );
    expect(error.issues.map((i) => i.variable).sort()).toEqual([
      'APP_URL',
      'DATABASE_URL',
      'NEXT_PUBLIC_SUPABASE_ANON_KEY',
      'NEXT_PUBLIC_SUPABASE_URL',
    ]);

    const ssl = expectEnvError(() =>
      loadServerEnv({
        APP_ENV: 'production',
        APP_URL: 'https://zuilt.example',
        DATABASE_URL: FAKE_DB,
        DATABASE_SSL: 'disable',
        ...PROD_SUPABASE,
      }),
    );
    expect(ssl.issues.map((i) => i.variable)).toEqual(['DATABASE_SSL']);

    const ok = loadServerEnv({
      APP_ENV: 'production',
      APP_URL: 'https://zuilt.example',
      DATABASE_URL: FAKE_DB,
      ...PROD_SUPABASE,
    });
    expect(ok.APP_ENV).toBe('production');
    // The service-role key is not required: no M2 code path uses it.
    expect(ok.SUPABASE_SERVICE_ROLE_KEY).toBeUndefined();
  });

  it('rejects secrets exposed through NEXT_PUBLIC_ variables', () => {
    const error = expectEnvError(() =>
      loadServerEnv({
        NEXT_PUBLIC_GEMINI_API_KEY: 'x'.repeat(30),
        NEXT_PUBLIC_SUPABASE_SERVICE_ROLE_KEY: 'y'.repeat(30),
      }),
    );
    expect(error.issues.map((i) => i.variable).sort()).toEqual([
      'NEXT_PUBLIC_GEMINI_API_KEY',
      'NEXT_PUBLIC_SUPABASE_SERVICE_ROLE_KEY',
    ]);
  });

  it('allows the browser-safe Supabase variables', () => {
    const env = loadServerEnv({
      NEXT_PUBLIC_SUPABASE_URL: 'https://example.supabase.co',
      NEXT_PUBLIC_SUPABASE_ANON_KEY: 'anon-key-placeholder-for-tests',
    });
    expect(configurationStatus(env)).toEqual({
      database: false,
      supabase: true,
      supabaseServiceRole: false,
      ai: false,
      portfolioFetch: false,
      opportunitySearch: false,
    });
  });

  it('only allows gemini as the AI provider (no fallback provider)', () => {
    expect(() => loadServerEnv({ AI_PROVIDER: 'openai' })).toThrow(EnvValidationError);
    expect(loadServerEnv({ GEMINI_API_KEY: 'test-key-not-real-000' }).AI_PROVIDER).toBe('gemini');
  });
});

describe('loadPublicEnv', () => {
  it('only returns browser-safe keys', () => {
    const env = loadPublicEnv({
      NEXT_PUBLIC_SUPABASE_URL: 'https://example.supabase.co',
      SUPABASE_SERVICE_ROLE_KEY: 'should-not-appear-in-public-env',
      DATABASE_URL: FAKE_DB,
    });
    expect(Object.keys(env)).toEqual(['NEXT_PUBLIC_SUPABASE_URL']);
  });
});

describe('DATABASE_URL fallback', () => {
  it('uses POSTGRES_URL without its query params when DATABASE_URL is unset', () => {
    const env = loadServerEnv({
      POSTGRES_URL:
        'postgres://u:p@pooler.example.com:6543/postgres?sslmode=require&supa=base-pooler.x',
    });
    expect(env.DATABASE_URL).toBe('postgres://u:p@pooler.example.com:6543/postgres');
  });

  it('prefers DATABASE_URL when both are set', () => {
    const env = loadServerEnv({
      DATABASE_URL: 'postgres://a:b@db.example.com:5432/postgres',
      POSTGRES_URL: 'postgres://u:p@pooler.example.com:6543/postgres',
    });
    expect(env.DATABASE_URL).toBe('postgres://a:b@db.example.com:5432/postgres');
  });
});
