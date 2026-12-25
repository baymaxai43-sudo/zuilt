# ZUILT

AI career and opportunity automation platform. Tell ZUILT what you want to achieve; it understands your
situation, asks for what is missing, plans the work, finds real opportunities and helps you pursue them.

> **Status: in development — Milestone M1 (Foundation and Architecture).**
> There are no user-facing features yet. Accounts, workspaces, CVs, campaigns and the assistant arrive in
> later milestones (see [docs/deferred.md](docs/deferred.md)).

## Repository layout

```
apps/
  web/        Next.js (App Router) web app + typed API routes (/api/*)
  worker/     Background worker skeleton (durable queue lands in M10)
packages/
  config/     Environment validation (zod) and static app config
  errors/     Typed application errors + API envelope
  logger/     Structured JSON logger with secret redaction
  db/         Postgres client, health probe, Supabase-compatible migration runner
  ai/         Model provider abstraction (Gemini only, config-driven, no fallback)
supabase/
  migrations/ SQL migrations (Supabase CLI layout)
  ci/         Vanilla-Postgres shim for CI only (Supabase roles/auth stubs)
docs/         Architecture, API, implementation log, deferred work
scripts/      Repository tooling (secret scan)
```

## Requirements

- Node.js 22 (`.nvmrc`)
- pnpm 10 (`corepack enable` picks up the version pinned in `package.json`)
- Optional: a Postgres database (Supabase project or local Postgres) for DB readiness and migrations

## Getting started

```bash
pnpm install
cp .env.example apps/web/.env.local   # fill in what you have; empty values are treated as unset
pnpm dev                              # http://localhost:3000, health at /api/health
pnpm dev:worker                       # worker skeleton (idles until M10)
```

Without `DATABASE_URL` the app still starts and `/api/health` reports `degraded` with
`database: not_configured`. With `APP_ENV=production`, missing/invalid configuration stops the
server at boot with a list of the offending variable names (never their values).

## Commands

| Command                        | What it does                                                        |
| ------------------------------ | ------------------------------------------------------------------- |
| `pnpm lint`                    | ESLint across the monorepo (zero warnings allowed)                  |
| `pnpm typecheck`               | `tsc --noEmit` in every package (strict)                            |
| `pnpm test`                    | Vitest in every package                                             |
| `pnpm build`                   | Next.js production build + worker bundle                            |
| `pnpm db:migrate`              | Apply pending migrations to `DATABASE_URL`                          |
| `pnpm db:migrate --ci-shim`    | Same, after creating Supabase roles/auth stubs (vanilla Postgres)   |
| `pnpm check:secrets`           | Fail if tracked files contain secret-shaped strings or `.env` files |
| `pnpm format` / `format:check` | Prettier                                                            |

DB integration tests run when `TEST_DATABASE_URL` points at a **throwaway** Postgres (CI does this
with a service container). Never point it at a real project: the tests apply migrations.

## Environment variables

Every variable is listed (without values) in [`.env.example`](.env.example) and validated by
[`packages/config/src/env.ts`](packages/config/src/env.ts). Secrets are server-only; a secret-looking
`NEXT_PUBLIC_*` variable is rejected at startup.

## Documentation

- [Architecture](docs/architecture.md)
- [API](docs/api.md)
- [Implementation log](docs/implementation-log.md)
- [Deferred work and tests](docs/deferred.md)
