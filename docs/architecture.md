# ZUILT architecture

This document describes the architecture as built, and the seams later milestones plug into. It is
updated at every milestone. The product requirements live in the ZUILT scope specification (v2.0).

## 1. Principles

- **Separation of concerns.** Frontend (`apps/web` UI), backend (`apps/web` API routes + `packages/*`
  services), database (`supabase/migrations`), integrations (adapters behind interfaces, e.g.
  `packages/ai`) and workers (`apps/worker`) are separate units. Packages never import the web app
  (enforced by ESLint `no-restricted-imports`).
- **Fail fast, fail safe.** Configuration is validated once at process start. Errors reaching clients
  are typed and generic; details stay in redacted server logs.
- **Database is the authority.** Authorization will be enforced by Postgres Row Level Security plus
  server-side checks, never by frontend filtering. A CI test fails if any `public` table lacks RLS.
- **No fabricated data.** Nothing in the product shows sample data as if it were real.
- **One AI provider, no silent fallback.** Gemini only, selected by configuration in one place.

## 2. Monorepo

pnpm workspaces. Internal packages export TypeScript source (`"exports": "./src/index.ts"`); the web app
compiles them via `transpilePackages`, the worker bundles them with tsup, tests run them directly with
Vitest. TypeScript is `strict` with `noUncheckedIndexedAccess` everywhere.

| Unit            | Responsibility                                                            | Depends on                       |
| --------------- | ------------------------------------------------------------------------- | -------------------------------- |
| `@zuilt/errors` | `AppError` hierarchy, error codes → HTTP status, success/error envelopes  | —                                |
| `@zuilt/logger` | JSON-lines logger, levels, child bindings, key- and value-based redaction | —                                |
| `@zuilt/config` | zod env schema, `getServerEnv()`, public env, static app metadata         | errors, zod                      |
| `@zuilt/db`     | Postgres client, readiness probe, migration runner + CLI                  | config, errors, logger, postgres |
| `@zuilt/ai`     | `AiProvider` interface, `GeminiProvider` (stub), `getAiProvider(env)`     | config, errors                   |
| `@zuilt/web`    | Next.js App Router UI and `/api/*` routes                                 | all packages                     |
| `@zuilt/worker` | Background process: poll loop, job contracts, graceful shutdown           | config, db, errors, logger       |

## 3. Configuration

`packages/config/src/env.ts` defines one zod schema for every process.

- Empty strings are treated as unset (a copied `.env.example` validates).
- All issues are reported together, by variable name and rule only — values never appear in messages
  or `details`.
- Production rules: `DATABASE_URL` required, `DATABASE_SSL=disable` refused, `APP_URL` must be https.
- Any `NEXT_PUBLIC_*` variable that looks like a secret (service role, secret, private, password,
  Gemini, API key, database) is rejected, so secrets cannot be shipped in the browser bundle.
- Web: `src/instrumentation.ts` validates at server boot. Under `next start` an invalid environment
  logs a `fatal` line and exits with code 1. Worker and migrate CLI do the same.
- Variables needed by later milestones (Supabase keys, `GEMINI_API_KEY`) are optional now and become
  required by the milestone that uses them.

## 4. API layer

All routes live under `apps/web/src/app/api` and are wrapped by `createApiRoute`
(`apps/web/src/lib/api/handler.ts`), which:

1. assigns a request id (keeps a well-formed incoming `x-request-id`, else `req_<uuid>`),
2. runs the handler and wraps its result in `{ ok: true, data, requestId }`,
3. converts any thrown value with `toErrorEnvelope` → `{ ok: false, error: { code, message, requestId, details? } }`,
4. logs one structured line per request and sets `cache-control: no-store` and `x-request-id`.

Unknown `/api/*` paths return the `NOT_FOUND` envelope (catch-all route). Authentication (M2),
workspace authorization (M3) and rate limiting will be added as wrapper options so routes never
re-implement them. Contracts are documented in [api.md](api.md).

## 5. Errors

`AppError(code, message, { details, cause, expose })`. `expose` defaults to true for 4xx and false for
5xx; a non-exposed error is returned with its generic message and without details. Zod errors map to
`VALIDATION_ERROR` with `path`/`message`/`code` per issue (no input values). Anything else becomes
`INTERNAL_ERROR`.

## 6. Logging

`createLogger({ level, bindings, sink })` writes JSON lines (`time`, `level`, `msg`, bindings, fields).
Every field and message passes through `redact`:

- **Key-based:** password, secret, token, api key, private key, service role, authorization, cookie,
  session, credential, DSN, database URL, connection string, signature, OTP, card number, CVV, SSN.
- **Value-based:** credentials in URLs (`scheme://user:***@host`), Bearer/Basic tokens, JWTs, Google
  API keys, `sk-`/`pk-` style keys, Supabase `sb_secret_`/`sb_publishable_` keys, GitHub tokens and
  `key=value` secrets in free text.
- Errors are serialized (name, message, stack, code, cause) with the same redaction; cycles are safe.

`console.*` is banned by lint outside scripts so all output goes through the redacting logger.

## 7. Database

- **Engine:** Supabase Postgres. Server code connects with `postgres` (postgres.js), `prepare: false`
  so Supabase's transaction pooler works. This privileged connection is for server/worker use only.
- **Migrations:** `supabase/migrations/<YYYYMMDDHHMMSS>_<name>.sql`, the Supabase CLI layout. The
  runner (`packages/db/src/migrations.ts`) records versions in `supabase_migrations.schema_migrations`
  — the table the Supabase CLI uses — so `supabase db push` and `pnpm db:migrate` agree. Each migration
  runs in its own transaction under a Postgres advisory lock; editing an applied migration is refused.
  Migrations are forward-only.
- **M1 schema (`20261225000000_foundation.sql`):** `extensions` schema with `pgcrypto` and `citext`;
  `private` schema (not exposed by the Data API) with `private.set_updated_at()` trigger function;
  default privileges that stop new `public` functions being executable by everyone. **No product tables
  yet** — each later milestone creates its own tables with RLS enabled in the same migration.
- **RLS readiness:** policies from M2 will use Supabase's `auth.uid()` and the `anon`,
  `authenticated`, `service_role` roles. For vanilla Postgres in CI, `supabase/ci/bootstrap.sql`
  recreates those roles and `auth.jwt()/uid()/role()` (reading the `request.jwt.claims` GUC, like
  Supabase), so policies can be tested by setting role + claims inside a transaction. The shim is
  refused when `APP_ENV` is staging or production and must never be applied to a Supabase project.
- **Planned request path (M2/M3):** user requests use a Supabase client carrying the user's JWT, so RLS
  applies; the service-role/privileged connection is reserved for the worker and narrowly scoped admin
  operations with explicit server-side authorization.

## 8. Health

`GET /api/health` = liveness + readiness. The probe runs `select 1` and reads the latest applied
migration, bounded by `HEALTH_DB_TIMEOUT_MS`. Outcomes: `ok` (200), `degraded` when `DATABASE_URL` is
not set (200), `unhealthy` when the DB is down or times out (503). Error text from the driver is logged
(redacted), never returned. `GET /api/health/live` never touches the DB.

## 9. AI provider abstraction

`packages/ai` defines `AiProvider { name, model, isConfigured(), generate(request) }` and a registry
containing only `gemini`. `getAiProvider(env)` is the single place a provider is chosen
(`AI_PROVIDER`, `GEMINI_MODEL`, `GEMINI_API_KEY`). There is no fallback chain: when Gemini is missing or
fails, the call fails with a typed error. In M1 `generate()` returns `CONFIG_ERROR` without a key and
`NOT_IMPLEMENTED` with one; real calls, structured output and tool calling arrive in M6. The provider
never serializes its key.

## 10. Worker

`apps/worker` is a long-running Node process: validates env, checks the DB when configured, then runs a
poll loop (`Worker`) over a `JobSource` with bounded concurrency, dispatching to `JobHandler`s by type
and draining in-flight work on SIGTERM/SIGINT within `WORKER_SHUTDOWN_TIMEOUT_MS`. M1 ships
`UnconfiguredJobSource`, which never yields jobs. `--once` boots, polls once and exits (CI smoke test).

Planned M10 design (spec §13): a `background_jobs` table claimed with `FOR UPDATE SKIP LOCKED`, leases
with expiry for crash recovery, idempotency keys with unique constraints, capped exponential retries,
cancellation flags, per-step progress in `execution_steps`, and audit logging. This keeps the queue in
Postgres (no extra infrastructure) and transactional with credit deductions (M11).

## 11. Security baseline (M1)

- No secrets in the repo: `.env*` ignored except `.env.example`; `pnpm check:secrets` runs in CI.
- Secrets are server-only (env validation blocks `NEXT_PUBLIC_` secrets; `server-only` guards server
  modules from client import).
- Security headers on every response (`nosniff`, `X-Frame-Options: DENY`, referrer and permissions
  policy); `x-powered-by` disabled.
- API responses never include stack traces, driver errors or configuration values.

## 12. CI

`.github/workflows/ci.yml` (push to `main`, all pull requests): install (frozen lockfile) → secret scan
→ format check → lint → typecheck → migrations against a Postgres 16 service container (applied, then
re-run to prove idempotency) → tests including DB integration tests → build → worker smoke (`--once`)
→ web smoke (`next start`, `/api/health` must report `ok`).

## 13. Architectural decisions (M1)

| Decision                                                            | Why                                                                                    | Impact                                                                                      |
| ------------------------------------------------------------------- | -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| Next.js route handlers as the backend for now, services in packages | Spec §17 allows it; keeps one deployable early                                         | Services are framework-free, so a dedicated backend can be extracted later without rewrites |
| Own migration runner compatible with Supabase CLI history table     | CI can migrate a plain Postgres container without Docker-in-Docker or the Supabase CLI | Both tools can be used against the same database                                            |
| Postgres-backed durable queue planned (M10)                         | Transactional with app data, no extra infra                                            | Revisit if throughput needs exceed Postgres                                                 |
| Zero-dependency logger instead of pino                              | Small surface, redaction fully under test, runs in Next and worker alike               | Swappable behind the `Logger` interface                                                     |
