# ZUILT

> **Since 2026-12-29 ZUILT is one chat.** The member says what they want and the assistant does
> the work in the same thread. The CV Library, Campaigns, Opportunities, Applications and Activity
> pages were removed (their URLs redirect to the chat; data and API stay). See
> [docs/product-flow.md](docs/product-flow.md). The milestone notes below describe how each part was
> built.

AI career and opportunity automation platform. Tell ZUILT what you want to achieve; it understands your
situation, asks for what is missing, plans the work, finds real opportunities and helps you pursue them.

> **Status: in development — M1–M10 and the personal-assistant agent are merged; the one-flow chat upgrade (phases 1–4: speed, CV in chat, campaign = chat, find and email) is merged or in review; phases 5–6 (Autopilot default, restyle) next; next: M11 (credits, plans and payments).**
> Accounts (Supabase Auth), workspaces, invitations, the onboarding gate, the workspace switcher,
> workspace settings and member management work (M1–M3). M4 adds the professional profile (facts with
> source, confidence and verification status, review/correction), the CV library (private storage,
> signed uploads, verified files, versions, deterministic text extraction, Gemini-structured
> extraction that never invents facts) and portfolio links (SSRF-protected, robots-aware, Firecrawl).
> AI extraction and portfolio reading report "not configured" until `GEMINI_API_KEY` /
> `FIRECRAWL_API_KEY` are set. M5 adds campaigns: independent objectives with a clear target,
> preferences, campaign-specific CV selection, campaign-scoped context and facts (never promoted
> automatically), a lifecycle (pause, resume, archive, restore, delete) and a per-campaign automation
> permission (ask first by default; limited or full automation only by owners/admins — recorded now,
> enforced from M9/M10). M6 adds the central assistant: private conversations about your profile or
> one campaign, ZUILT's own missing-information checks, clarification questions whose answers are
> saved at the right scope (campaign context, campaign CV, or profile — never across scopes), and
> Gemini replies with read-only tool calling and suggestions that stay unverified until you confirm
> them. Without `GEMINI_API_KEY` the assistant says it is not configured and only shows the rule
> checks. AI turns are rate limited per user and workspace. M7 adds orchestration: for each request the
> assistant selects only the specialists the task needs, queues the runnable ones (Context, CV
> intelligence, Portfolio) on a Postgres-backed job queue that the worker runs in the background with
> retries and crash recovery, isolates failures per specialist, and shows progress in the chat and in a
> private Activity page. Specialists that arrive later (discovery, matching, applications, messages,
> follow-ups) are shown as not available yet — never faked. M8 adds opportunity discovery: per campaign,
> ZUILT searches for real job listings (search provider behind an adapter; listing pages read through
> the SSRF/robots-safe fetcher), stores each with its source URL and retrieval time, detects duplicates,
> sets aside invalid or unverifiable results, researches companies from public search results and
> scores each listing against the campaign with a transparent **rule-based estimate** and an
> explanation. The campaign page has an Opportunities panel (run discovery, shortlist, dismiss).
> Discovery says "not configured" until `SERPER_API_KEY` is set. M9 (in review) adds applications:
> per opportunity, grounded CV tailoring, cover letters, answers and outreach/follow-up drafts written
> only from information you provided or verified (unsupported statements are removed and shown), an
> approval record for every external action (ask first by default; **Autopilot** grants approvals
> automatically and audits them) and application tracking. Nothing is sent before M10. Later sections arrive in later
> milestones (see [docs/deferred.md](docs/deferred.md)); their navigation entries say so instead of
> showing data.
>
> **Hosting split (2026-12-27):** the web app on Vercel holds no database or provider keys; it calls
> the backend HTTP API on Rumpty with the signed-in user's Supabase access token. The backend (one
> service: API + job worker) holds the database connection and every provider key.

| Milestone                                            | Status                                                    |
| ---------------------------------------------------- | --------------------------------------------------------- |
| M1 Foundation and architecture                       | Done                                                      |
| M2 Authentication and workspace creation             | Done                                                      |
| M3 Workspace management                              | Done                                                      |
| M4 Professional identity and CV library              | Done (live Supabase / Gemini / Firecrawl checks deferred) |
| M5 Campaign management                               | Done (live Supabase checks deferred)                      |
| M6 Central agent and context                         | Done (live Supabase / Gemini checks deferred)             |
| M7 Agent orchestration (routing, progress, Activity) | Done (live Supabase / worker checks deferred)             |
| M8 Opportunity discovery and research                | Done (live search / Firecrawl / worker checks deferred)   |
| M9 Application intelligence and approvals            | In review (draft PR; nothing is sent before M10)          |

## Repository layout

```
apps/
  web/        Next.js (App Router) web app on Vercel: UI, sign-in, calls the backend API (no database)
  worker/     Backend service on Rumpty: serves the HTTP API (@zuilt/api) + runs the job worker
packages/
  api/        Backend HTTP API: routes (/api/*), router, CORS, bearer-token auth, /health, node:http
  config/     Environment validation (zod) and static app config
  errors/     Typed application errors + API envelope
  logger/     Structured JSON logger with secret redaction
  db/         Postgres client, health probe, Supabase-compatible migration runner
  ai/         Model provider abstraction (Gemini only, config-driven, no fallback)
  workspaces/ Workspaces, memberships, invitations, onboarding (RLS-scoped services)
  identity/   Professional facts, CV library + extraction, portfolio (SSRF-safe), storage adapter
  campaigns/  Campaigns, CV selection, campaign context/facts, lifecycle, automation permission
  agent/      Central assistant: conversations, context checks, clarifications, Gemini turns, tools
  opportunities/ Discovery: search adapter, normalisation, dedupe, company research, rule-based matching
supabase/
  migrations/ SQL migrations (Supabase CLI layout)
  ci/         Vanilla-Postgres shim for CI only (Supabase roles/auth stubs)
docs/         Spec, milestones, architecture, API, implementation log, deferred work
render.yaml   Rumpty Blueprint (one web service: backend API + worker)
Dockerfile    Backend image for Rumpty (API + worker; no web app)
AGENTS.md     Rules for coding agents contributing a milestone
scripts/      Repository tooling (secret scan)
```

## Requirements

- Node.js 22 (`.nvmrc`)
- pnpm 10 (`corepack enable` picks up the version pinned in `package.json`)
- Optional: a Postgres database (Supabase project or local Postgres) for DB readiness and migrations

## Getting started

```bash
pnpm install
cp .env.example .env                  # backend: database, provider keys, Supabase URL/anon key
cp .env.example apps/web/.env.local   # web: NEXT_PUBLIC_API_URL + Supabase URL/anon key
pnpm dev:worker                       # backend API on http://localhost:4000 (/health) + job worker
pnpm dev                              # web app on http://localhost:3000
```

Empty values are treated as unset. In development the web app calls the API at
`http://localhost:4000` and the API accepts browser calls from `http://localhost:3000` (override with
`NEXT_PUBLIC_API_URL` / `CORS_ALLOWED_ORIGINS`). The dev backend reads `.env` through your shell or
tooling (for example `set -a; . ./.env; set +a`).

Sign-in needs a Supabase project: set `NEXT_PUBLIC_SUPABASE_URL` and `NEXT_PUBLIC_SUPABASE_ANON_KEY`
for both processes and `DATABASE_URL` (the project's Postgres, `postgres` role) for the backend, then
run `pnpm db:migrate`. In the Supabase
dashboard add `<APP_URL>/auth/callback` to the redirect URLs. Without Supabase variables the sign-in
pages say that authentication is not configured.

CV files go to the private Supabase Storage bucket `cv-files`, created (with its policies) by
`pnpm db:migrate`; uploads use signed URLs issued with the signed-in user's session, so no
service-role key is needed. Set `GEMINI_API_KEY` to enable CV/portfolio extraction and
`FIRECRAWL_API_KEY` to enable portfolio reading; without them the app says so and extracts nothing.

Without `DATABASE_URL` the backend still starts and `/health` reports `degraded` with
`database: not_configured`. With `APP_ENV=production`, missing/invalid configuration stops the
server at boot with a list of the offending variable names (never their values).

## Commands

| Command                        | What it does                                                        |
| ------------------------------ | ------------------------------------------------------------------- |
| `pnpm lint`                    | ESLint across the monorepo (zero warnings allowed)                  |
| `pnpm typecheck`               | `tsc --noEmit` in every package (strict)                            |
| `pnpm test`                    | Vitest in every package                                             |
| `pnpm build`                   | Next.js production build + backend (API + worker) bundle            |
| `pnpm db:migrate`              | Apply pending migrations to `DATABASE_URL`                          |
| `pnpm db:migrate --ci-shim`    | Same, after creating Supabase roles/auth stubs (vanilla Postgres)   |
| `pnpm check:secrets`           | Fail if tracked files contain secret-shaped strings or `.env` files |
| `pnpm format` / `format:check` | Prettier                                                            |

DB integration tests run when `TEST_DATABASE_URL` points at a **throwaway** Postgres (CI does this
with a service container). Never point it at a real project: the tests apply migrations.

## Environment variables

Every variable is listed (without values) in [`.env.example`](.env.example) and validated by
[`packages/config/src/env.ts`](packages/config/src/env.ts) (a web schema for Vercel, a server schema
for the backend). Secrets live only on the backend; a secret-looking `NEXT_PUBLIC_*` variable is
rejected at startup.

## Deploy

- **Web app → Vercel.** Import the repository, set **Root Directory** to `apps/web` (framework:
  Next.js) and set `APP_ENV=production`, `APP_URL` (https), `NEXT_PUBLIC_API_URL` (the backend's https
  URL), `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY`. The web app needs **no**
  `DATABASE_URL`, `DATABASE_SSL`, `GEMINI_*`, `FIRECRAWL_API_KEY` or `SERPER_API_KEY`; remove them from
  Vercel. Liveness: `/api/health/live`.
- **Backend → Rumpty.** One web service for `apps/worker` (HTTP API + job worker in one process):
  `render.yaml` is the Blueprint (`type: web`, health check `/health`), or create a Deployment that
  builds the root `Dockerfile`. Set `APP_ENV=production`, `APP_URL`, `CORS_ALLOWED_ORIGINS` (the web
  app's exact https origin, comma-separated if several), `DATABASE_URL`, `DATABASE_SSL=require`,
  `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY`, `GEMINI_API_KEY`, `GEMINI_MODEL`,
  `FIRECRAWL_API_KEY`, `SERPER_API_KEY`. Rumpty sets `PORT`. Secrets are declared `sync: false`.
  `APP_URL` on Rumpty is the **web app's** URL (invitation links and the Gmail callback send people
  there).
- **Gmail sending (M10) → Rumpty only.** Set `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`,
  `GOOGLE_OAUTH_REDIRECT_URI` (`https://<backend host>/api/integrations/gmail/callback`, registered
  in Google Cloud) and `ENCRYPTION_KEY` (`openssl rand -base64 32`). All four or Gmail stays "not
  configured" (logged by variable name at start; nothing crashes); `/health` reports
  `integrations.gmail.configured`. Apply the M9 and M10 migrations first. Step by step, including
  the Google Cloud Console and the 7-day token limit of unpublished apps:
  [docs/gmail-setup.md](docs/gmail-setup.md).
- **Migrations** are a manual, idempotent step from a trusted machine:
  `DATABASE_URL=… DATABASE_SSL=require pnpm db:migrate`. CI and the deployments never migrate the live
  database.

Details: [architecture §15](docs/architecture.md#15-deployment).

## Contributing (coding agents)

From M7 on, each milestone is built by a coding agent on its own branch and PR, then reviewed and
merged by the maintainer. Read [AGENTS.md](AGENTS.md) first, then [docs/spec.md](docs/spec.md)
(§19 rules), [docs/milestones.md](docs/milestones.md) and the implementation log's "resume here".
PR descriptions follow [the template](.github/pull_request_template.md).

## Documentation

- [Product specification](docs/spec.md)
- [Milestones and owner decisions](docs/milestones.md)

- [Architecture](docs/architecture.md)
- [Gmail setup](docs/gmail-setup.md)
- [API](docs/api.md)
- [Implementation log](docs/implementation-log.md)
- [Deferred work and tests](docs/deferred.md)
