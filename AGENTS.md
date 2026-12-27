# Rules for coding agents contributing to ZUILT

From M7 on, a coding agent builds each milestone and opens the pull request; the maintainer
(Hark) reviews it, marks it ready and merges it. These rules are mandatory.

## Before you start

1. Read [docs/spec.md](docs/spec.md) — the product specification is the source of truth. Its
   **§19 "Development rules"** are mandatory, and §18 lists each milestone's deliverables.
2. Read [docs/milestones.md](docs/milestones.md): milestone status, success criteria and the owner
   decisions already made (automation permission, Jobberman-style goal, hosting, Gemini only,
   Postgres queue, rate limiting).
3. Read the **"Current status (resume here)"** section of
   [docs/implementation-log.md](docs/implementation-log.md): it says exactly where to pick up.
4. Read [docs/architecture.md](docs/architecture.md), [docs/api.md](docs/api.md) and
   [docs/deferred.md](docs/deferred.md), and inspect the existing code before adding anything.

## Scope and branches

- **One milestone per pull request**, on a branch named `mN-<short-name>` (for example
  `m7-agent-orchestration`), branched from the latest `main`. Do not skip milestones or build later
  milestones' features in ways that damage the architecture.
- Open the PR as a **draft**. **Never merge, never mark it ready for review, never delete
  branches, never push to `main`** — the reviewer does that.

## Repository conventions

- pnpm workspaces (`pnpm install --frozen-lockfile`), Node 22, TypeScript `strict`. Business logic
  lives in `packages/*` (framework-free services); `packages/api` holds every data API route (served
  on Rumpty by `apps/worker`, which also runs the job worker); `apps/web` (Vercel) holds the UI and
  calls the API with the user's access token — it has **no database access** (lint-enforced), and new
  data routes never go there.
- **Database changes only through migrations** in `supabase/migrations/`, named
  `YYYYMMDDHHMMSS_<name>.sql`, timestamped after the latest one. Never edit a merged migration.
- **Every table has RLS.** API roles get `SELECT` at most — **no direct writes**. Every write goes
  through a `private.*` `SECURITY DEFINER` function (empty `search_path`) that checks `auth.uid()`,
  membership and role, raises `ZA`-class errors with a stable reason, and writes the **audit log**
  (`private.write_audit_log`). Grant new operations to `authenticated` only and end the migration
  with `revoke execute on all functions in schema private from public`.
- Services run queries through `withUserContext` (RLS as the signed-in user) and call
  `requireMembership` first. Map SQL reasons to **typed errors** (`AppError` + a per-package reason
  table); never return ad-hoc error JSON. API routes (`packages/api/src/routes/*`, listed in
  `API_ROUTES` in `packages/api/src/router.ts`) use `createApiRoute`, `readJson` with strict zod
  schemas, and the success/error envelope.
- AI goes only through `@zuilt/ai` (`AiProvider`; Gemini is the only provider, no fallback). Every
  AI-calling endpoint must be rate limited per user and workspace and recorded in `ai_usage_events`
  (see `private.begin_ai_call`). External actions must pass `authorizeToolCall` /
  `campaignRequiresApproval`.
- **Tests for everything:** unit tests, API route tests, and DB integration tests on real Postgres
  (`TEST_DATABASE_URL` pointing at a **throwaway** server; suites create and drop their own
  databases via `@zuilt/db/testing`). Cover grants, RLS and cross-workspace isolation for new tables.

## Required checks (all must pass before you report)

```bash
pnpm format:check && pnpm lint && pnpm typecheck && pnpm check:secrets && pnpm test && pnpm build
```

CI runs the same steps plus migrations (applied twice) and smoke tests. Update the CI smoke steps
when you add pages or migrations.

## Never

- Never commit or print secrets; secrets are server-only and come from the environment.
- Never run anything against the live Supabase project or any other real database; no
  `DATABASE_URL` for production work. Migrations on live systems are applied by the owner.
- Never present mock or sample data as real. When a credential is missing, implement the
  integration behind its interface, test it with injected fakes, and show an honest
  "not configured" state at runtime. Never fake AI output.
- Never claim an integration works without a test; record what could not be tested in
  `docs/deferred.md`.
- Never name the AI model's company in user-facing copy. The worker host is called "Rumpty".

## Pull request

- The PR description follows the spec's **milestone reporting format** (the
  [PR template](.github/pull_request_template.md) has the sections): objective, features, database,
  API, frontend, integrations, tests executed and results, deferred tests, known limitations,
  remaining work, completion status — with exact files, migrations and test counts.
- In the same PR, update `docs/implementation-log.md` (new entry + refreshed "resume here" for the
  next milestone), `docs/architecture.md`, `docs/api.md`, `docs/deferred.md`, `docs/milestones.md`
  (status → "In review") and `README.md`.
