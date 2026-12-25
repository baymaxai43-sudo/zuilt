# Implementation log

Newest first. One entry per milestone (or significant change), listing exact files, migrations and tests.

## 2026-12-25 — M1 Foundation and Architecture

**Environment inspected first:** new empty repository; no existing ZUILT code, database or
infrastructure was reused or modified. No existing Supabase project was touched.

**Toolchain pinned:** Node 22, pnpm 10.34.10, TypeScript 5.9.3 (strict), Next.js 16.5.3 (Turbopack),
React 19, Tailwind CSS 4, ESLint 9 (flat config, typescript-eslint, Next + react-hooks plugins),
Vitest 3.2, zod 4, postgres.js 3.4, tsup 8, tsx 4, Prettier 3.

**Delivered**

- Monorepo: `package.json`, `pnpm-workspace.yaml`, `tsconfig.base.json`, `eslint.config.mjs`,
  `.prettierrc.json`, `.nvmrc`, `.npmrc`, `.gitignore`, `.env.example`.
- `packages/errors` — `AppError` + subclasses, codes → HTTP, `toErrorEnvelope`, `toSuccessEnvelope`,
  zod-error mapping.
- `packages/logger` — JSON logger, levels, child loggers, key/value redaction (`redact.ts`).
- `packages/config` — zod env schema, fail-fast `loadServerEnv`/`getServerEnv`, public env,
  production rules, `NEXT_PUBLIC_` secret guard, `configurationStatus`, app metadata.
- `packages/db` — postgres.js client factory (`client.ts`), readiness probe (`health.ts`, `probe.ts`),
  Supabase-compatible migration runner (`migrations.ts`) and CLI (`cli/migrate.ts`, `--ci-shim`).
- `packages/ai` — `AiProvider` interface, `GeminiProvider` stub, single-provider registry.
- `apps/web` — Next.js App Router app: `instrumentation.ts` + `instrumentation-node.ts` (boot-time env validation, exit on invalid
  env under `next start`), `lib/api/handler.ts` (typed route wrapper), `lib/server/health.ts`,
  `lib/server/runtime.ts`, routes `/api/health`, `/api/health/live`, `/api/[...path]` (404 envelope),
  placeholder home page and 404 page, security headers.
- `apps/worker` — `Worker` poll loop with concurrency and graceful drain, job contracts
  (`jobs.ts`), `UnconfiguredJobSource`, entry `main.ts` (`--once` smoke mode), tsup bundle.
- `supabase/migrations/20261225000000_foundation.sql`; `supabase/ci/bootstrap.sql` (CI-only shim).
- `scripts/check-secrets.mjs` secret scan.
- `.github/workflows/ci.yml`.
- Docs: `README.md`, `docs/architecture.md`, `docs/api.md`, `docs/deferred.md`, this log.

**Migrations:** `20261225000000_foundation` — extensions schema (`pgcrypto`, `citext`), `private`
schema, `private.set_updated_at()`, default privilege lock-down. No product tables.

**Tests (Vitest):** errors 9, logger 9, config 12, ai 4, db 8 unit + 5 integration
(integration runs when `TEST_DATABASE_URL` is set), worker 5, web 9 — 61 total.

**Verified locally:** lint, typecheck, unit tests, production build; migrations applied to a local
Postgres 17 (fresh database and re-run idempotency), DB integration tests 5/5; `next start` served
`/api/health` as `ok` (DB up, latest migration reported), `degraded` (no `DATABASE_URL`) and `503
unhealthy` (DB unreachable, no error text leaked); `APP_ENV=production` with missing config exits 1;
worker `--once` and SIGTERM drain.

**Issues found and fixed during M1:** postgres.js reserved connections have no `begin()` — the runner
now drives `begin/commit/rollback` explicitly on the reserved connection (caught by the integration
test); `next start` keeps serving 500s after an instrumentation error — it now exits with code 1.
