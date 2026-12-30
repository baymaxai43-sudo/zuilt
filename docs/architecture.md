# ZUILT architecture

This document describes the architecture as built, and the seams later milestones plug into. It is
updated at every milestone. The product requirements live in the ZUILT scope specification (v2.0).

## 1. Principles

- **Separation of concerns.** Frontend (`apps/web` UI on Vercel), backend (the HTTP API in
  `packages/api` + `packages/*` services, served on Rumpty by `apps/worker`), database
  (`supabase/migrations`), integrations (adapters behind interfaces, e.g. `packages/ai`) and the job
  worker (`apps/worker`, same process as the API) are separate units. Packages never import the web
  app, and the web app never touches the database or provider keys (both enforced by ESLint).
- **Fail fast, fail safe.** Configuration is validated once at process start. Errors reaching clients
  are typed and generic; details stay in redacted server logs.
- **Database is the authority.** Authorization is enforced by Postgres Row Level Security plus
  server-side checks, never by frontend filtering. A CI test fails if any `public` table lacks RLS.
- **No fabricated data.** Nothing in the product shows sample data as if it were real.
- **One AI provider, no silent fallback.** Gemini only, selected by configuration in one place.

## 2. Monorepo

pnpm workspaces. Internal packages export TypeScript source (`"exports": "./src/index.ts"`); the web app
compiles the few it imports (types and pure subpaths) via `transpilePackages`, the backend service
bundles them with tsup, tests run them directly with Vitest. TypeScript is `strict` with `noUncheckedIndexedAccess` everywhere.

| Unit                   | Responsibility                                                                                                                                                                                                                                                                                | Depends on                                                      |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| `@zuilt/errors`        | `AppError` hierarchy, error codes → HTTP status, success/error envelopes                                                                                                                                                                                                                      | —                                                               |
| `@zuilt/logger`        | JSON-lines logger, levels, child bindings, key- and value-based redaction                                                                                                                                                                                                                     | —                                                               |
| `@zuilt/config`        | zod env schema, `getServerEnv()`, public env, static app metadata                                                                                                                                                                                                                             | errors, zod                                                     |
| `@zuilt/db`            | Postgres client, readiness probe, migration runner + CLI                                                                                                                                                                                                                                      | config, errors, logger, postgres                                |
| `@zuilt/ai`            | `AiProvider` interface, `GeminiProvider` (real `generateContent` + structured output), `getAiProvider(env)`                                                                                                                                                                                   | config, errors                                                  |
| `@zuilt/workspaces`    | Workspaces, memberships, invitations, onboarding state, member management and the role permission matrix (RLS-scoped services), input schemas, invitation tokens                                                                                                                              | db, errors, zod                                                 |
| `@zuilt/identity`      | M4: professional facts, CV library (files, versions, text extraction), AI structuring + grounding, portfolio (SSRF-safe fetch, robots, Firecrawl), storage adapter                                                                                                                            | ai, db, errors, logger, workspaces, unpdf, fflate               |
| `@zuilt/campaigns`     | M5: campaigns, CV selection, campaign context and facts, lifecycle and permission rules, automation permission + `campaignRequiresApproval`; pure rules in `@zuilt/campaigns/model` (safe for client components)                                                                              | db, errors, identity, workspaces, zod                           |
| `@zuilt/agent`         | M6: central assistant — conversations, context retrieval, rule-based missing-information checks, clarification questions, Gemini turn (tool phase + structured output), output guard (scope, grounding, references), tool registry with the automation gate; client-safe `@zuilt/agent/model` | ai, campaigns, db, errors, identity, logger, workspaces, zod    |
| `@zuilt/opportunities` | M8: search adapter (Serper / unconfigured), listing-page retrieval via the M4 fetcher, normalisation + dedupe keys, rule-based matching with explanations, discovery pipeline, company research, services and the worker handler                                                              | campaigns, db, errors, identity, workspaces, zod                |
| `@zuilt/api`           | Backend HTTP API: route handlers (Web `Request` → `Response`), path router, CORS, bearer-token auth verified with Supabase, health, `node:http` adapter                                                                                                                                       | all service packages, `@supabase/supabase-js`                   |
| `@zuilt/web`           | Next.js App Router UI on Vercel; calls the backend API (server components and browser) with the user's access token; sign-up/in/out and the active-workspace cookie; Supabase session proxy. No database                                                                                      | config, errors, logger, types + pure subpaths, `@supabase/ssr`  |
| `@zuilt/worker`        | The Rumpty backend service: serves `@zuilt/api` on `PORT` and runs the job poll loop (job contracts, graceful shutdown) in one process                                                                                                                                                        | api, agent, config, db, errors, identity, logger, opportunities |

## 3. Configuration

`packages/config/src/env.ts` defines two zod schemas: the **server** schema (`loadServerEnv` /
`getServerEnv`) for the backend service and scripts, and the **web** schema (`loadWebEnv` /
`getWebEnv`) for the Next.js app, which only knows `APP_ENV`, `APP_URL`, `LOG_LEVEL`,
`NEXT_PUBLIC_API_URL` and the two public Supabase values — no database, no provider keys.

- Empty strings are treated as unset (a copied `.env.example` validates).
- All issues are reported together, by variable name and rule only — values never appear in messages
  or `details`.
- Production rules (server): `DATABASE_URL` required, `DATABASE_SSL=disable` refused, `APP_URL` must
  be https, `CORS_ALLOWED_ORIGINS` required and https. Production rules (web): `NEXT_PUBLIC_API_URL`
  and `APP_URL` must be https, `NEXT_PUBLIC_SUPABASE_URL` / `NEXT_PUBLIC_SUPABASE_ANON_KEY` required.
- `CORS_ALLOWED_ORIGINS` is a comma-separated list of exact origins (scheme + host + optional port;
  no path, no trailing slash, no wildcard). Outside production it defaults to
  `http://localhost:3000`. `PORT` (default 4000) is where the backend API listens.
- Any `NEXT_PUBLIC_*` variable that looks like a secret (service role, secret, private, password,
  Gemini, API key, database) is rejected, so secrets cannot be shipped in the browser bundle.
- Web: `src/instrumentation.ts` validates the web schema at server boot. Under `next start` an invalid
  environment logs a `fatal` line and exits with code 1. The backend service and migrate CLI do the
  same with the server schema.
- From M2, `NEXT_PUBLIC_SUPABASE_URL` and `NEXT_PUBLIC_SUPABASE_ANON_KEY` are required in production.
  `SUPABASE_SERVICE_ROLE_KEY` stays optional: no code path uses it (M4 storage runs with the user's
  own access token). `GEMINI_API_KEY` (M4 CV/portfolio extraction) and `FIRECRAWL_API_KEY` (M4
  portfolio fetching) are optional: without them those features answer "not configured" (`503`) and
  `/api/health` shows `ai: false` / `portfolioFetch: false`. `FIRECRAWL_API_URL` defaults to
  `https://api.firecrawl.dev`. A `NEXT_PUBLIC_*FIRECRAWL*` variable is rejected like other secrets.
- M8: `SERPER_API_KEY` (opportunity search) is optional; without it discovery runs end as
  `not_configured` and `/api/health` shows `opportunitySearch: false`. `SERPER_API_URL` defaults to
  the provider's search endpoint. Listing pages are read with the M4 Firecrawl fetcher
  (`FIRECRAWL_API_KEY`); without it listings are kept as unverified search results.
- M10: `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_OAUTH_REDIRECT_URI` and `ENCRYPTION_KEY`
  (backend only) turn on Gmail sending. They are optional in the schema and checked together by
  `gmailConfiguration()`: all four set and valid → configured; any missing → not configured; present
  but unusable (`ENCRYPTION_KEY` not 32 bytes of base64, redirect URI not https in production or not
  ending with `/api/integrations/gmail/callback`, odd client id/secret) → not configured. Never a
  startup failure. `gmailStartupReport()` logs one line at start naming the missing or malformed
  variables (never values) and warns when `APP_URL` points at the backend or localhost (the
  callback sends members to `APP_URL`). `/health` reports `integrations.gmail.configured` in every
  environment. Setup: [gmail-setup.md](gmail-setup.md).
- `GEMINI_MODEL` is set by the owner in the environment; the code default (`gemini-2.5-flash`) is
  retired and only applies when the variable is unset.
- The proxy reads the Supabase variables at runtime through `loadPublicEnv(process.env)`, and the root
  layout hands `NEXT_PUBLIC_API_URL` and the public Supabase values to browser code at request time
  (`<ClientConfig>`), so they are not inlined at build time.

## 4. API layer

**Where it runs.** Every data route lives in `packages/api` (`@zuilt/api`) and is served on Rumpty by
the backend service (`apps/worker`), not by Next.js. The Vercel web app calls it at
`NEXT_PUBLIC_API_URL`: browser code through `lib/client/api.ts`, server components through
`lib/server/backend.ts`. Paths, methods, bodies and envelopes are the ones the Next.js routes served
before (M1–M8); `router.ts` holds the table (67 routes), a literal segment wins over a `:param`
(`POST /api/workspaces/active`), unknown paths answer `404 NOT_FOUND`, a known path with another
method answers `405 METHOD_NOT_ALLOWED` with `Allow`. The `node:http` adapter (`server.ts`) converts
to Web `Request`/`Response`, caps bodies at 1 MB (413) and drops bodies for `HEAD`.

**Authentication.** The web app keeps the Supabase session in its cookies. Each API call carries the
session's access token as `Authorization: Bearer <token>` — the browser reads it with
`createBrowserClient` (Supabase's cookies are readable by design), server components with the
server client. The API never uses cookies: `auth.ts` verifies the token with `auth.getUser(token)`
(Supabase Auth server, anon key only, at most once per request); a missing, malformed, expired or
forged token is `401 UNAUTHENTICATED`, an Auth outage `502` (not exposed), an Auth rate limit `429`.
The verified token is also what M4 storage calls use, so bucket RLS applies as before. Membership,
roles, RLS (`withUserContext`), `private.*` checks, audit and the SQL rate limits are unchanged.

**CORS** (`cors.ts`, around the router). Only origins in `CORS_ALLOWED_ORIGINS` (exact match) get
`Access-Control-Allow-Origin` (with `Vary: Origin` on every response and
`Access-Control-Expose-Headers: x-request-id, x-zuilt-active-workspace`). A preflight from an allowed
origin answers `204` (methods `GET, POST, PUT, PATCH, DELETE, OPTIONS`; headers `authorization,
content-type, x-request-id, x-zuilt-workspace`; max-age 600 s); from any other origin `403` without
CORS headers. Credentials are never allowed (bearer tokens, no cookies). Requests without `Origin`
(server components, health checks) pass through.

**Route wrapper.** Every route is wrapped by `createApiRoute` (`packages/api/src/handler.ts`), which:

1. assigns a request id (keeps a well-formed incoming `x-request-id`, else `req_<uuid>`),
2. runs the handler and wraps its result in `{ ok: true, data, requestId }`,
3. converts any thrown value with `toErrorEnvelope` → `{ ok: false, error: { code, message, requestId, details? } }`,
4. logs one structured line per request and sets `cache-control: no-store` and `x-request-id`,
5. resolves route params (`ctx.params`) and gives the handler the caller's active-workspace hint
   (`ctx.workspace`: the `x-zuilt-workspace` request header; a change is answered as
   `x-zuilt-active-workspace`, empty = cleared),
6. refuses state-changing requests from browsers on other origins: for non-GET methods an `Origin`
   must be the API's own or in `CORS_ALLOWED_ORIGINS`; without `Origin`, `Sec-Fetch-Site` must not be
   `cross-site` (defence in depth: a bearer token cannot be ridden cross-site anyway).

`readJson(request, schema)` accepts only `application/json` bodies up to 16 KB and validates them with
zod (`.strict()` schemas reject unknown fields).

Route logic lives in factories (`packages/api/src/routes/*.ts`, `createRoutes(services)`), bound to
`defaultServices` (`services.ts`: logger, env, `sql()`, `auth(request)`, `identity()`,
`allowedOrigins()`). Tests bind the same factories to an in-memory auth stand-in (bearer tokens) and a
throwaway database, and also run the whole app over real HTTP. Every handler gets identity only from
`requireUser(gateway)` and calls `requireMembership` before touching workspace data.

**What stays in the web app.** Only routes that manage cookies on the web origin: `POST
/api/auth/register|login|logout` (Supabase session cookies), `POST /api/session/active-workspace`
(the active-workspace preference cookie), `/auth/callback` and `/auth/confirm` (email links), and
`/api/health/live`. They keep the cookie wrapper `apps/web/src/lib/api/handler.ts` (same-origin
check, `CookieJar`). Unknown `/api/*` paths on the web origin answer `404 NOT_FOUND`. Contracts are
documented in [api.md](api.md).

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
- **CI shim:** for vanilla Postgres, `supabase/ci/bootstrap.sql` recreates the `anon`,
  `authenticated`, `service_role` roles, a minimal `auth.users` (id, email, `email_confirmed_at`,
  `raw_user_meta_data`) and `auth.jwt()/uid()/role()` reading the `request.jwt.claims` GUC exactly like
  Supabase. The shim is refused when `APP_ENV` is staging or production and must never be applied to
  a Supabase project. `@zuilt/db/testing` (`createTestDatabase`) creates a uniquely named throwaway
  database per test suite, applies the shim and all migrations, and drops it afterwards.
- **Request path (M2, implemented):** user requests run on the server's own Postgres connection inside
  `withUserContext(sql, actor, fn)` (`packages/db/src/context.ts`): one transaction that sets
  `request.jwt.claims` (`sub` = the verified Supabase user id, `role` = `authenticated`) and
  `SET LOCAL ROLE authenticated`. This is what Supabase's Data API does per request, so `auth.uid()`
  and every RLS policy apply unchanged. Both settings are transaction-local, so nothing leaks across
  pooled connections (works with the transaction pooler). Anonymous reads use `withAnonContext`
  (`anon` role). The connecting role must be allowed to `SET ROLE authenticated/anon` (true for
  Supabase's `postgres` role; verified against the shim in CI, deferred against a live project).
- **Why not PostgREST/supabase-js for data (decision change from M1's plan):** the same RLS policies
  apply either way, but the direct path lets one request run several statements in one transaction
  (invite acceptance, onboarding checks), keeps SQL typed in one service layer, and is fully testable
  on CI Postgres. supabase-js is used for **Auth only**.

### 7.1 M2 schema (`20261225100000_auth_workspaces.sql`)

| Table                   | Purpose                                                                                  |
| ----------------------- | ---------------------------------------------------------------------------------------- |
| `users`                 | One row per `auth.users` row (id FK, email). Created/updated by triggers on `auth.users` |
| `user_profiles`         | Display name, onboarding state (`onboarding_cv_status`, `onboarding_completed_at`)       |
| `workspaces`            | Name (1–80 chars), unique slug (`name-xxxxxx`), creator                                  |
| `workspace_members`     | PK (workspace, user), role enum `owner` / `admin` / `member`                             |
| `workspace_invitations` | Email (citext), role (never owner), **sha256 token hash only**, expiry, accepted/revoked |
| `audit_logs`            | Append-only events: workspace, actor, action (`workspace.created` …), target, metadata   |

- One open invitation per (workspace, email) (partial unique index); re-inviting revokes the old one.
- RLS is enabled on every table. API roles get **no write grants** on workspaces, memberships,
  invitations or audit logs; the only write path is a `private.*` SECURITY DEFINER function that checks
  `auth.uid()` and the caller's role. `user_profiles` allows the owner to update three columns only.
- Read policies: own `users`/`user_profiles` rows plus co-members'; workspaces and members of
  workspaces you belong to; invitations and audit logs of workspaces where you are owner/admin.
  `token_hash` is excluded from the column grant, so no API role can read it.
- `private` helpers (empty `search_path`): policy helpers `is_workspace_member`, `has_workspace_role`,
  `shares_workspace_with` (SECURITY DEFINER to avoid RLS recursion); operations `create_workspace`,
  `create_workspace_invitation`, `revoke_workspace_invitation`, `accept_workspace_invitation(_by_id)`,
  `list_my_invitations`, `get_invitation_preview` (the only function `anon` may execute); internal
  `require_user`, `current_confirmed_email`, `write_audit_log`, `accept_invitation_locked` (not
  executable by API roles). Execute is revoked from `PUBLIC` on the whole schema and granted one by one.
- Errors use SQLSTATE class `ZA` with a stable reason as the message (`ZA409 invitation_used`, …);
  `@zuilt/workspaces` maps allow-listed reasons to typed `AppError`s with `details.reason`.
- Email comparisons inside functions are explicit `lower(a::text) = lower(b::text)`: with an empty
  `search_path` the citext operators are not visible (caught by an integration test).

### 7.2 M3 schema (`20261225200000_workspace_management.sql`)

No new tables: M3 adds write paths and an invariant on the M2 tables, which keep RLS and keep **no
direct write grants** for API roles.

- **Operations** (SECURITY DEFINER, empty `search_path`, granted to `authenticated` one by one):
  `rename_workspace`, `delete_workspace` (owner, exact-name confirmation), `change_workspace_member_role`,
  `remove_workspace_member`, `leave_workspace`, `transfer_workspace_ownership`.
- **Internal helpers** (not executable by API roles): `lock_workspace_for_change(ws, allowed_roles)`
  takes a `FOR UPDATE` lock on the workspace row, then checks membership (non-member → `ZA404
workspace_not_found`) and role (`ZA403 forbidden`); `count_workspace_owners`.
- **Concurrency:** every membership change locks the workspace row first, so two owners demoting each
  other at once are serialised and the second sees one owner left (tested with concurrent calls).
- **Owner invariant:** a deferred constraint trigger (`workspace_members_keep_owner` →
  `private.enforce_workspace_has_owner`) refuses, at commit, any update/delete that leaves an existing
  workspace with no owner (`ZA409 last_owner`) — even for privileged connections that bypass the
  functions. It is skipped when the workspace itself is deleted, and when the membership disappears
  because the user account was deleted (account deletion must not be blocked; see deferred.md).
- **Audit:** `workspace.renamed` (from/to), `workspace.deleted` (written before the delete; its
  `workspace_id` becomes NULL by the FK, the id stays in `target_id`), `workspace.member_role_changed`
  (from/to/self, `via: transfer` when part of a transfer), `workspace.member_removed`,
  `workspace.member_left`, `workspace.ownership_transferred`. No-op role changes write nothing.
- The slug is a stable identifier and does not change on rename.

**Role matrix** (DB-enforced; `packages/workspaces/src/permissions.ts` mirrors it for the UI and early
403s, and an integration test checks both agree for every caller × target × role combination):

| Action                                    | owner | admin            | member |
| ----------------------------------------- | ----- | ---------------- | ------ |
| View workspace, members                   | yes   | yes              | yes    |
| Rename                                    | yes   | yes              | no     |
| Invite / revoke invitations (M2)          | yes   | yes              | no     |
| Change role of a member/admin             | yes   | yes (not owners) | no     |
| Grant owner / change an owner's role      | yes   | no               | no     |
| Remove a member/admin                     | yes   | yes              | no     |
| Remove another owner                      | yes   | no               | no     |
| Leave                                     | yes\* | yes              | yes    |
| Transfer ownership (caller becomes admin) | yes   | no               | no     |
| Delete workspace                          | yes   | no               | no     |

\* not while they are the last owner. Several owners are allowed (co-owners).

### 7.3 M4 schema (`20261225300000_identity_cv_library.sql`)

| Table                     | Purpose                                                                                                      |
| ------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `professional_identities` | One per workspace (created on first use)                                                                     |
| `professional_facts`      | Category + JSON value, source/scope/verification/confidence/evidence/original value, review and rejection    |
| `cvs`                     | Title, description, `target_roles[]`, current version (deferrable FK)                                        |
| `cv_versions`             | Immutable versions: storage path, original name, MIME, sizes, sha256, upload + extraction status and reasons |
| `portfolio_sources`       | URL/host, fetch/extraction status and reason, untrusted fetched text + hash, reuse consent (by/at)           |
| `portfolio_projects`      | Suggested/confirmed/rejected projects with evidence, confidence, duplicate link                              |

- Composite FKs `(id, workspace_id)` keep children in their parent's workspace; every table has RLS
  (SELECT for members) and **no write grants** for API roles.
- Write path: `private.add/update/review/delete_professional_fact`, `create_cv_upload`,
  `complete_cv_upload`, `reject_cv_upload`, `record_cv_text`, `claim/record/fail_cv_extraction`,
  `update_cv`, `delete_cv`, `add_portfolio_source`, `claim_portfolio_source`, `record_portfolio_fetch`,
  `record_portfolio_extraction`, `fail_portfolio_source`, `review_portfolio_project`,
  `set_portfolio_reuse`, `delete_portfolio_source`; internal (not granted): `require_workspace_role`,
  `ensure_professional_identity`, `insert_extracted_facts`, `lock_cv_version`, `lock_portfolio_source`.
  Storage policy helpers `cv_object_workspace`, `can_read/upload/delete_cv_object`.
- Every state change is audited (`profile.fact_*`, `cv.upload_started`, `cv.version_uploaded`,
  `cv.version_rejected`, `cv.extraction_succeeded|failed`, `cv.updated`, `cv.deleted`, `portfolio.*`).
- Limits: 1000 facts, 100 CVs, 20 portfolio sources per workspace; 50 versions per CV; extracted text ≤
  200 000 chars; fetched page text ≤ 100 000 chars.

### 7.4 M5 schema (`20261226000000_campaign_management.sql`)

| Table              | Purpose                                                                                                                                                                                                                   |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `campaigns`        | Target (role required; industry, location, arrangements, types, level), salary, company/skill lists, instructions, status, execution settings, automation permission (mode, cap, allowed actions/destinations, set by/at) |
| `campaign_cvs`     | `(campaign_id, cv_id)` selection, `is_primary` (one per campaign, partial unique index), composite FKs to both sides                                                                                                      |
| `campaign_context` | Campaign-scoped records (`note`/`preference`/`constraint`) with source, verification, confidence, `review_after` (§6.4)                                                                                                   |

- `professional_facts` gains `campaign_id` and `scope = 'campaign'` (check: scope campaign ⇔
  campaign_id set; composite FK `(campaign_id, workspace_id)` with cascade).
- RLS on every new table (SELECT for members), **no write grants**. Write path:
  `private.create_campaign`, `update_campaign` (jsonb field objects, allow-listed keys, typed parsing,
  constraint violations → `ZA422 invalid_campaign`), `set_campaign_status`, `set_campaign_automation`,
  `delete_campaign`, `set_campaign_cvs`, `add/update/delete_campaign_context`,
  `add/update/delete/promote_campaign_fact`. Internal (not granted): `lock_campaign` (row lock +
  membership + role + archived check), `lock_campaign_fact`, `check_campaign_fields`,
  `campaign_field_keys`, `jsonb_text_list/_text_or_null/_int_or_null`, `valid_label_list`,
  `valid_host_list`, trigger `campaign_cvs_keep_primary`.
- The M4 functions `update/review/delete_professional_fact` are re-created to ignore campaign facts,
  and `insert_extracted_facts` de-duplicates against identity facts only (a campaign fact never stops
  a CV suggestion reaching the review queue, and is never promoted by it).
- Audit: `campaign.created`, `campaign.updated` (changed field names), `campaign.paused|resumed|
archived|restored|deleted`, `campaign.automation_changed` (from/to + limits), `campaign.cvs_changed`,
  `campaign.context_added|edited|deleted`, `campaign.fact_added|edited|deleted|promoted`.

### 7.5 M6 schema (`20261227000000_central_agent.sql`)

| Table                  | Purpose                                                                                                                                                                                                                                                                                                |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `agent_conversations`  | One chat with the central assistant; `workspace_id`, optional `campaign_id` (composite FK, cascade), `owner_id`, title, message count. **Private to its owner** (RLS: owner + member).                                                                                                                 |
| `agent_messages`       | Ordered (`seq`) messages: `role` user/assistant, `kind` text/reply/notice, `generated_by` user/ai/rules/system (checks: replies are AI and carry provider+model), JSON `payload` (≤32 KB). Owner-only RLS.                                                                                             |
| `agent_clarifications` | Questions asked (key, label, question, reason, `answer_type` text/choice + options), where the answer is saved (`save_target` campaign_context / campaign_cv / profile_fact — must match the scope), status, answer and the saved record ids. Member-visible; answered only by the conversation owner. |
| `ai_usage_events`      | One row per AI turn: provider, model, status, failure reason, AI calls, tokens. The rate-limit ledger; survives conversation deletion. Users see only their own rows.                                                                                                                                  |

- `campaign_context` gains `evidence` and `agent_message_id` (only for `source = 'agent'`).
- `professional_facts.source` gains `agent` (workspace-chat suggestions; always
  `ai_extracted_unverified` with confidence and evidence; joins the existing review queue).
- Write path (granted to `authenticated` only): `create/rename/delete_agent_conversation`,
  `append_agent_message`, `begin_ai_call` (rate limits + one turn per conversation),
  `finish_ai_call`, `add_agent_clarifications` (skips keys open/dismissed here or answered in the
  scope with a live record), `answer_agent_clarification` (saves at the scope as **user-provided**
  data), `dismiss_agent_clarification`, `add_agent_proposals` (AI replies only; evidence required;
  stores unverified records and lists their ids in the reply payload), `confirm_campaign_context`.
  Internal: `lock_agent_conversation` (owner + membership + archived-campaign check).
- Rate limits (SQL, per user per workspace): 6 AI turns/minute, 100/24 h; 500/24 h per workspace;
  `agent_busy` while a turn started <2 min ago is unfinished. Serialised with an advisory lock.
- Audit: `agent.conversation_created|renamed|deleted`, `agent.clarification_answered|dismissed`,
  `campaign.context_added` (via clarification), `campaign.context_suggested|confirmed`,
  `profile.fact_added` (via clarification), `profile.fact_suggested`.

### 7.6 M8 schema (`20261229000000_opportunity_discovery.sql`)

| Table                        | Purpose                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `opportunity_discovery_runs` | One discovery pass per campaign (`trigger` manual/agent): status (queued, running, completed, failed, not_configured, cancelled), provider, queries, counts (results, new, duplicates, invalid, excluded), invalid reasons. Campaign cards read "last run" from here.                                                                                                                                                          |
| `opportunities`              | One real listing per campaign: title, company, location, arrangement, type, salary text, skills, deadline, application and source URL, provider, `retrieved_via` (search_result / listing_page), `verification`, fetch time, seen count, triage `status` (new / shortlisted / dismissed) and the latest match (score, method `rules`, explanation). Unique per campaign by canonical URL key and by title+company fingerprint. |
| `opportunity_sources`        | Every URL an opportunity was seen at (duplicates at another URL attach here).                                                                                                                                                                                                                                                                                                                                                  |
| `company_research`           | Source-attributed research notes per company and workspace (search results with URLs; unverified).                                                                                                                                                                                                                                                                                                                             |

- RLS: workspace members may `SELECT`; no direct writes for API roles.
- Member functions (`authenticated`): `request_opportunity_discovery` (campaign must be active; one
  open run per campaign, 10 per member per workspace and 30 per workspace per 24 h; audited
  `opportunity.discovery_requested`) and `set_opportunity_status` (audited
  `opportunity.status_changed`).
- Worker functions (not granted to API roles), all checked against the job's lease token:
  `begin_discovery_run`, `record_discovered_opportunity` (dedupe in SQL), `finish_discovery_run`,
  `abandon_discovery_run`, `record_opportunity_match`, `record_company_research` (audited
  `opportunity.discovery_finished`, `opportunity.company_researched`).
- Queue: job type `opportunity.discovery`; trigger `background_jobs_sync_discovery_run` keeps the run
  status in step with its job (retry → queued, given up → failed, cancelled). Specialists
  `discovery`, `research`, `matching` become runnable in `private.agent_specialist_runnable`.
- New reasons: `opportunity_not_found` (ZA404), `discovery_in_progress`, `campaign_not_active`,
  `lease_lost` (ZA409), `access_revoked` (ZA403), `invalid_opportunity`, `invalid_job` (ZA422),
  `discovery_rate_limited`, `workspace_discovery_rate_limited` (ZA429).

### 7.7 M9 schema (`20261230000000_application_intelligence.sql`)

`applications` (one per opportunity; CV + CV version used; tracking stage), `application_documents`
(immutable versions per kind with grounding report and SQL-computed `content_sha256`), `approvals`
(action, destination, covered documents, payload summary + `payload_sha256`, decision or automation
authorisation, execution fields for M10; one open approval per application and action),
`application_events` (member-visible timeline, mirrored to `audit_logs`). `ai_usage_events` gains
`application_document` and `application_id`. RLS: workspace members read; no direct writes.

### 7.8 Agent PA schema (`20261230100000_agent_assistant.sql`)

`agent_memories` (member-private preferences/facts/goals/constraints the member asked the assistant
to keep; chat memories carry the member's words as evidence) and `agent_actions` (every
data-changing step the assistant proposes, with status, authorisation `user_confirmed|autopilot`,
the automation mode at the time, outcome and 24 h expiry). `agent_conversations` gains `summary` +
`summary_through_seq`. RLS: the owning member reads their own rows; writes only through `private.*`
functions; `propose_agent_action` re-checks the conversation scope (campaign chats only touch their
campaign) and decides Autopilot (`agent_action_autopilot_eligible` + M9 Autopilot conditions).

### 7.9 M10 schema (`20261231000000_integrations_durable_execution.sql`)

`integration_connections` (one per member, workspace and provider `gmail`: status connected /
reconnect_required / disconnected, scopes, revoke result; readable only by its member),
`integration_credentials` (the AES-256-GCM-encrypted refresh token; **no API-role access**),
`integration_oauth_states` (sha256 of the state, encrypted PKCE verifier, 10 minute expiry, single
use; no API-role access), `approval_executions` (one per approval — the idempotency key — with
queued → sending → sent, or waiting_for_connection / failed / outcome_unknown / skipped / cancelled;
workspace members read), `follow_ups` (scheduled follow-up emails, each backed by a `send_followup`
approval), `background_job_dead_letters` (jobs that exhausted their attempts; no API-role access).
Queue: job type `approval.execute`, `background_jobs.heartbeat_at`, worker functions
`heartbeat_background_job` and `recover_background_jobs`. `approvals.execution_status` gains
`in_progress`; a deferred trigger queues the execution when an approval becomes approved and cancels
it when the approval closes. Member functions: `begin_integration_oauth`, `disconnect_integration`,
`schedule_follow_up`, `cancel_follow_up`; backend-only: `consume_integration_oauth_state`,
`save_integration_connection`, `integration_credential_for`, `begin_approval_execution`,
`finish_approval_execution`.

## 8. Health

`GET /health` (and the same report at `GET /api/health`) on the backend service = liveness +
readiness, with `service: "zuilt-api"`; Rumpty's health check uses `/health`. The probe runs `select 1` and reads the latest applied
migration, bounded by `HEALTH_DB_TIMEOUT_MS`. Outcomes: `ok` (200), `degraded` when `DATABASE_URL` is
not set (200), `unhealthy` when the DB is down or times out (503). Error text from the driver is logged
(redacted), never returned. Outside production the report includes `configuration` (booleans only,
including `corsOrigins` and `gmail`). In every environment it includes
`integrations: { gmail: { configured } }` (a boolean, M10). `GET /api/health/live` never touches the DB; the web app serves its own
`/api/health/live` (it has no database to report on).

## 9. AI provider abstraction

`packages/ai` defines `AiProvider { name, model, isConfigured(), generate(request) }` and a registry
containing only `gemini`. `getAiProvider(env)` is the single place a provider is chosen
(`AI_PROVIDER`, `GEMINI_MODEL`, `GEMINI_API_KEY`). There is no fallback chain: when Gemini is missing or
fails, the call fails with a typed error.

Since M4 `GeminiProvider.generate()` calls `POST /v1beta/models/<model>:generateContent` (key in the
`x-goog-api-key` header, never in the URL or serialised output): system messages become
`systemInstruction`; `responseSchema` turns on `responseMimeType: application/json` + the schema
(structured output); temperature defaults to 0; a 60 s timeout composes with the caller's
`AbortSignal`. Failures are `AiProviderError` (`UPSTREAM_ERROR`, not exposed) with a stable reason:
`ai_timeout`, `ai_unreachable`, `ai_rate_limited`, `ai_unauthorized`, `ai_http_error`, `ai_blocked`
(safety/finish reasons), `ai_truncated`, `ai_empty`, `ai_bad_json`. Response bodies of failed calls are
discarded unread. The HTTP handling is unit-tested with an injected `fetch`; **no live call has been
made yet** (no key; see deferred.md).

**Tool calling (M6).** `GenerateRequest.tools` (name, description, parameter schema) becomes
`tools[].functionDeclarations` with `functionCallingConfig: AUTO`; returned `functionCall` parts are
`GenerateResult.toolCalls` (with Gemini thought signatures kept and sent back). Assistant messages
carry `toolCalls`; `tool` messages carry one result (`toolName`, JSON content) and consecutive results
are grouped into one turn. Tools and `responseSchema` cannot be combined in one request, so the agent
runs a tool phase and then one structured call. Thought parts are never treated as answer text.
`@zuilt/ai/testing` exports `TestOnlyScriptedAiProvider` for tests (never used in app code).

## 10. Backend service (API + worker)

`apps/worker` is the one Rumpty service, a long-running Node process: validates env, checks the DB
when configured, serves the HTTP API (`@zuilt/api`, CORS + router + `/health`) on `PORT` (default
4000; keep-alive 65 s for the host's load balancer), then runs a poll loop (`Worker`) over a `JobSource` with bounded concurrency, dispatching to `JobHandler`s by type
and draining in-flight work on SIGTERM/SIGINT within `WORKER_SHUTDOWN_TIMEOUT_MS`. With `DATABASE_URL`
set it uses `PostgresJobSource` (M7) on the durable `background_jobs` queue and registers the
`agent.specialist` and (M8) `opportunity.discovery` handlers (lease 300 s; discovery bounded by a
240 s timeout); without a database it idles on `UnconfiguredJobSource` and says so.
On SIGTERM it stops accepting HTTP connections while in-flight jobs drain. `--once` boots, polls once
and exits without listening (CI smoke test). A failure that cannot even be recorded (database
down) is logged, never thrown; the job's lease expires and it is handed out again.

**Queue (M7, spec §13).** `background_jobs` lives in Postgres (no extra infrastructure, transactional
with the rows it serves — and with credit deductions in M11). Rules are in SQL, worker-only (not
granted to API roles): `private.claim_background_jobs` (`FOR UPDATE SKIP LOCKED`, lease token +
`locked_until`, attempts counted at claim, expired leases re-claimed while attempts remain, given up on
the last attempt), `complete_background_job` (only under the current lease), `fail_background_job`
(retry after a capped exponential backoff — 15 s, 30 s, 60 s … 10 min — up to `max_attempts`, default
3; `last_error` is a stable slug, never a raw message). Each job has a unique idempotency key. M10 adds
OAuth/email job types, cancellation by the user and follow-up scheduling on the same table.

## 11. Authentication, sessions and workspaces (M2)

**Supabase Auth via `@supabase/ssr`.** `lib/auth/supabase-gateway.ts` implements the `AuthGateway`
interface (`getUser`, `signUp`, `signInWithPassword`, `signOut`, `exchangeCodeForSession`,
`verifyEmailOtp`) with `createServerClient` and the request's `CookieJar`. Sessions are Supabase's
chunked `sb-<project>-auth-token` cookies (`SameSite=Lax`), plus the no-store cache headers the library
asks for. Only the anon key is used.

- **Identity** is always `auth.getUser()` (validated by the Auth server), never the cookie contents.
- **Proxy** (`src/proxy.ts`, Next 16's rename of middleware) refreshes the session on page requests
  (`getClaims()`), writes refreshed cookies to the request and response, and redirects signed-out
  visitors away from `/app*` and `/onboarding*`. It is a fast path only.
- **Server-side checks:** `lib/server/viewer.ts` (`getViewer` cached per request, `requireSignedIn`,
  `requireAppViewer`) is called by every protected page and the `/app` layout; it reads `GET /api/me`
  from the backend with the session's access token (signed out when there is no token or the API
  answers 401). API routes call `requireUser` (bearer token verified with Supabase) and
  `requireMembership`. The database re-checks everything via RLS.
- **Email links:** `/auth/callback?code=` (PKCE) and `/auth/confirm?token_hash=&type=` set the session
  and redirect to a sanitised `next` path; failures go to `/login?error=link_invalid`.
- **Open redirects:** `safeNextPath` accepts only same-site paths (no `//`, `/\`, schemes, control
  characters, `/api/*` or `/auth/*`).
- **Onboarding gate** (spec §5): signed in → no workspace → `/onboarding/workspace` (create one, or
  accept an invitation addressed to your confirmed email) → `/onboarding/cv` (CV upload arrives in M4;
  the step can only be skipped and says so) → `/app`. `/onboarding` routes to the first open step.
- **Invitations:** owners/admins create a link for an email + role (`admin`/`member`). The token is
  32 random bytes (base64url); only sha256 is stored; the link is returned once (`inviteUrl`). Expiry
  is 7 days (DB enforces 1 h – 30 days). Accepting requires the signed-in user's **confirmed** email
  to equal the invited email (case-insensitive), the invitation to be open and unexpired; it is
  single-use (same-user double submit is idempotent). New registrants follow `/invite/<token>` →
  register/sign in with `next` back to the link → accept. Invitation emails are not sent yet (M10);
  the inviter shares the link.
- **Active workspace:** an httpOnly `zuilt_active_workspace` cookie on the web origin remembers the
  last created/joined/switched-to workspace. Server components send it to the API as
  `x-zuilt-workspace`; the API honours it only if the user is still a member (checked under RLS),
  otherwise the oldest membership is used. The API sets no cookies: when a call changes the active
  workspace it answers `x-zuilt-active-workspace: <id>` (empty = cleared) and the browser client stores
  it through the web app's `POST /api/session/active-workspace` before refreshing the page.

## 11a. Workspace management and app shell (M3)

- **Switching** (`POST /api/workspaces/active`): membership is checked under RLS before the change is
  reported (`x-zuilt-active-workspace`) and the web app writes its cookie; a non-member gets 404 and
  the cookie is untouched. The client then calls `router.refresh()`
  so every server component re-renders for the new workspace; no sign-out, and the user stays on the
  same page. The cookie is per browser, so switching in one tab changes the workspace other tabs see
  on their next navigation (documented limitation; URL-scoped workspaces can be added later without
  changing the API).
- **Leaving / deleting** moves the active workspace to the next remaining membership, or clears it, in
  which case `/app` sends the user to `/onboarding/workspace` (spec §3.2: a workspace is required).
- **App shell** (`components/app-shell.tsx`, client): the workspace switcher sits at the top of the
  navigation (spec §4.1), followed by the spec §4.2 navigation (`lib/navigation.ts`). Desktop/laptop
  (≥ `lg`): sticky sidebar. Tablet/mobile: a top bar with the current workspace and a menu button that
  opens the same navigation in a modal drawer (Escape/backdrop close, body scroll locked).
- **Switcher** (`components/workspace-switcher.tsx`): disclosure button showing the current workspace
  and role; panel lists the user's workspaces (from memberships loaded under RLS), "+ Create
  workspace" (`/app/workspaces/new`) and "Workspace settings" for owners/admins. Escape and outside
  click close it; focus moves into the panel and back to the button.
- **Unbuilt sections** (Agent, Opportunities, Applications, Activity, Integrations, Billing; CV
  Library shipped in M4, Campaigns in M5) resolve to `app/app/[section]/page.tsx`, an allow-listed page that names the
  milestone that delivers it and shows no data. Unknown slugs are 404.
- **Settings** (`/app/settings`): general (rename for owners/admins, read-only otherwise), members
  (role select and remove only where the matrix allows), transfer ownership (owners), leave (disabled
  with an explanation for the last owner), delete with typed-name confirmation (owners). The page
  loads data as the user under RLS; the forms carry no authority (the API and DB re-check).

## 11b. Professional identity, CV library and portfolio (M4)

Code: `packages/identity` (services and pipeline), `packages/api/src/routes/identity-routes.ts`
(API), `app/app/cv-library`, `app/app/profile`, `components/cv-library.tsx`,
`components/profile-editor.tsx`, onboarding CV step. Schema: §7.3.

**Facts (spec §3.3, §6.3, §6.4).** Everything ZUILT knows about the professional identity is a
`professional_facts` row: category + JSON value (zod schema per category, `facts.ts`), `source`
(`user`/`cv`/`portfolio`) with a reference to the CV version or portfolio source and a source label
that survives deletion, `scope` (`professional_identity`; `workspace` allowed; `campaign` since M5 — see §11c — and nothing is
promoted automatically), timestamps, `confidence` + verbatim `evidence` for AI
facts, `original_value` when a user corrected an AI value, `review_after` (review policy hook) and
`verification_status`: `user_provided` | `ai_extracted_unverified` | `user_verified`. DB constraints
make the combinations honest (a user fact cannot carry a confidence; an unverified fact must; only
unverified suggestions can be rejected). The profile shows user-provided and user-verified facts;
unverified ones sit in a review queue (accept / correct / reject) and are never presented as
verified. Rejected and corrected values are never re-suggested.

**CV upload (signed URLs, private bucket).**

1. `POST …/cvs/uploads` validates name/type/size, creates the CV (or the next version number under a
   row lock) and a `pending_upload` version through `private.create_cv_upload`; the object path
   `<workspace>/<cv>/<version>.<ext>` is decided by the database, never the client.
2. The server asks Supabase Storage for a signed upload URL **with the user's access token**
   (`AuthGateway.getAccessToken()`), so the bucket's INSERT policy is evaluated for that user; the
   browser `PUT`s the file straight to Storage (the app server never proxies the bytes).
3. `…/complete` downloads the object (size-capped stream), checks real size ≤ 10 MiB, magic bytes
   (`%PDF-` / ZIP) against the declared type and, for DOCX, the OOXML structure from the ZIP central
   directory only (entry count and uncompressed-size caps: no zip bombs). A bad file is `rejected`
   with its reason and the object deleted. A good one is marked `uploaded` with its sha256 and becomes
   current if it is the newest. Originals are immutable: no UPDATE policy, `x-upsert: false`, and a new
   version never overwrites an old one.
4. Text is extracted deterministically (pdf.js via `unpdf`, ≤ 50 pages, no font/eval features; DOCX
   `word/document.xml` runs/tabs/paragraphs) and stored on the version (`text_extracted`), or the
   version records `text_failed` with a reason (`text_empty` for scans — no OCR yet).

**Extraction (Gemini only, `extraction/structure.ts`).** Claim (`processing`, stale runs reclaimable
after 10 min; concurrent runs → `409`) → model call outside any transaction → parse → ground → one
transactional `private.record_cv_extraction` that replaces only earlier _unreviewed_ suggestions of
that version and inserts the new ones (skipping known/rejected/corrected values). Any failure goes to
`private.fail_cv_extraction` (`failed` + reason); because the write is a single statement-level
transaction, a failure at any step leaves existing facts exactly as they were (tested for provider
errors, malformed output and a DB failure injected mid-batch). Without `GEMINI_API_KEY` nothing is
claimed or written: `503 extraction_not_configured`.

**No invented facts.** The model gets the text only inside a block delimited by a random per-call
boundary, with system rules that the content is untrusted data and that only explicitly written
information may be returned with a verbatim evidence quote. Its JSON is then re-validated (zod, value
schemas) and **grounded**: key fields (names, titles, organisations, institutions, skills, links,
project names…) must occur in the source text after normalisation or the item is dropped; optional
fields that do not occur are dropped individually; evidence must occur verbatim; `current` survives only
with "present/current" in the evidence; link kinds are derived from the host, not the model.
`TestOnlyStubAiProvider` (in `@zuilt/identity/testing`, never imported by app code) drives tests.

**Portfolio (spec §7, §16).** `portfolio_sources` (URL, status, last error, fetched text, reuse
consent) and `portfolio_projects` (suggested → confirmed/rejected, duplicate detection against
confirmed projects). SSRF defence in depth (`portfolio/url.ts`, `ip.ts`, `safe-fetch.ts`):

- static policy on submit and on every hop: http/https only, no credentials, default ports only, no IP
  literals in any notation (WHATWG parsing normalises decimal/octal/hex forms first), no single-label,
  `localhost`, `.local`, `.internal`, `.home.arpa`, metadata host names;
- DNS: **every** resolved address must be globally routable (loopback, RFC 1918, CGNAT, link-local incl.
  `169.254.169.254`, multicast, reserved, documentation, ULA, IPv4-mapped/compatible, NAT64, 6to4,
  Teredo are refused);
- our own HTTP client pins the connection to the checked address (custom `lookup`, no rebinding),
  follows at most 3 redirects manually and re-checks each one, caps time and size, sends no cookies;
- robots.txt is checked through that client (RFC 9309 semantics, our product token `zuilt`, 5xx =
  disallow); Firecrawl (`FirecrawlAdapter`, `/v1/scrape`, markdown) fetches the page, and the final URL
  it reports is re-validated (static + DNS);
- page text is untrusted: stored as data, size-capped, only ever given to the model inside the
  untrusted block, and grounded like CV text.

Suggestions are not profile information until a person confirms them; confirmed projects are reusable
by campaigns only when an owner/admin set `reuse_authorized` (`listReusablePortfolioProjects`, the M5
hook). Without `FIRECRAWL_API_KEY` links are stored and `…/fetch` answers `503
portfolio_fetch_not_configured`.

**Campaign hook (M5, delivered — §11c).** CVs carry `target_roles` for role association; campaign
association is the `campaign_cvs` join table plus campaign-scoped facts with a campaign FK. M4 work runs inside the request; the M10 worker will call the same pipeline
functions.

**Storage policies** (`storage.objects`, bucket `cv-files`, private, 10 MiB, PDF/DOCX MIME allowlist):
SELECT for members of the workspace in the path; INSERT only to the exact path of an unexpired
pending version the caller started; DELETE only for objects no live version references (after a CV is
deleted or an upload rejected); no UPDATE. The CI shim recreates a minimal `storage` schema so these
policies are tested on vanilla Postgres; on Supabase the migration creates the bucket and policies.

## 11c. Campaigns (M5)

Code: `packages/campaigns` (`model.ts` rules, `schemas.ts`, `service.ts`, `errors.ts`),
`packages/api/src/routes/campaign-routes.ts`, pages `/app/campaigns`, `/app/campaigns/new`,
`/app/campaigns/[campaignId]`, components `campaign-card.tsx`, `campaigns.tsx`. Schema: §7.4.

**Independence (spec §3.4).** Every campaign row carries its own target, preferences, settings, CV
selection, context records and campaign facts. Nothing campaign-scoped is readable through another
campaign: services filter by `campaign_id`, SQL functions lock the campaign that owns the record, and
the identity paths exclude `scope = 'campaign'`. `getCampaignContext()` is the single read the agent
(M6) and application preparation (M9) should use: the campaign, its own context and facts, plus the
identity facts it may draw on (user-provided/user-verified only; portfolio facts and confirmed
projects only where `reuse_authorized`). Promotion of a campaign fact into the identity is an explicit,
audited user action (`promote_campaign_fact`), never automatic (spec §6.3).

**Lifecycle and execution safety.** `active ⇄ paused`, `active|paused → archived`, `archived → paused`
(restore never resumes work by surprise). Archived campaigns are read-only in the database (every
write locks the row and refuses `archived`). Delete needs a non-active campaign and the exact name.
No executions exist yet; when M7/M10 add them, delete/archive must additionally refuse or cancel
running executions inside the same locked transaction.

**CV association.** `campaign_cvs` with one primary; campaigns use each CV's current version (an
application in M9 must record the exact version it used). Deleting a CV cascades; the trigger keeps a
primary while any CV remains selected.

**Automation permission (owner request, spec §11).** `automation_mode`: `approval_required` (default)
| `limited` (only `allowed_actions`, only to `allowed_destinations` — empty means any — at most
`daily_cap` per day) | `full`. Only owners/admins can set `limited`/`full` (service check + DB
`require_workspace_role`); anyone can lower to `approval_required`. Who/when is stored and every change
audited. **M5 records the mode only.** `campaignRequiresApproval(campaign, action, usage?)` /
`approvalDecision` (`@zuilt/campaigns/model`) is the contract for M9/M10: call it before every
external action; it is conservative (non-active campaign, unknown action, unreadable destination or
missing usage count → approval required). M9/M10 must additionally: count external actions per
campaign per day transactionally (so the cap holds under concurrency), re-check the mode inside the
execution transaction, write the approval/auto-authorisation record (spec §11: action, destination,
payload summary, authorisation incl. "automation:<mode> set by X at T", timestamp, result), and
decide whether to re-confirm automation set by a user who has since lost owner/admin rights.

**Card counters.** From M8, opportunities discovered and last execution come from real discovery
runs (`null` / "not tracked yet" until a run has happened, never a made-up 0); applications
prepared stays `null` until M9.

## 11d. Central agent and context intelligence (M6)

Code: `packages/agent` (`context.ts`, `assessment.ts`, `output.ts`, `prompt.ts`, `tools.ts`,
`engine.ts`, `service.ts`), `packages/api/src/routes/agent-routes.ts`, pages `/app/agent`,
`/app/agent/[conversationId]`, component `agent.tsx`. Schema: §7.5.

**Scopes.** A conversation is either a workspace conversation (professional identity scope) or a
campaign conversation. Context comes from `retrieveAgentContext()` under the user's RLS: campaign
chats read only `getCampaignContext()` for their campaign (no other campaign, no unverified identity
suggestions); workspace chats read verified profile facts, a _count_ of pending suggestions, the CV
library and a campaign list. Answers and suggestions are only ever saved in the conversation's own
scope; nothing is promoted across scopes (spec §6.3).

**A turn** (`sendAgentMessage`, spec §6.1): rate-limit check (`begin_ai_call`, before anything is
stored) → store the user message → retrieve context → **rule checks** (`assessContext`: campaign CV
selection (asks to choose when the library has CVs, spec §6.2), salary, location, work
arrangement, target-vs-excluded industry contradiction, required skills not evidenced, verified
profile information; workspace: name, career goal, CV, skills, pending reviews) → if no AI key, an
honest notice (`generated_by = rules`) plus the rule questions → otherwise a read-only tool phase
(≤2 rounds, ≤4 calls; workspace chats only offer `get_campaign_details`) and one structured call
(`AGENT_TURN_SCHEMA`) → `sanitizeTurn` → store the reply, unverified suggestions and ≤3 questions
(blocking first, rules before AI, no repeats) → record usage. AI failures store a notice with the
reason and a failed usage event; nothing else is saved.

**Never fabricated.** The output guard decides the save scope (never the model), keeps a suggestion
only when its `evidence` is a verbatim quote of the user's own messages in the conversation (M4
grounding index), stores suggestions as unverified (`ai_inferred_unverified` campaign context /
`ai_extracted_unverified` profile facts) until a person confirms them, and drops references to ids
the user cannot see. Clarification answers are the user's own words and are stored as
`user_provided`. UI labels distinguish "ZUILT assistant" (AI), "ZUILT checks (rules, not AI)" and
system notices.

**Extension points for M7.** `AgentDeps.tools` takes a registry of `AgentTool`s (name, schema,
`permission: read | external_action`, scopes = context boundary, zod input, `run`). Every call goes
through `authorizeToolCall`, which refuses tools outside the conversation's scope and applies the
campaign automation permission (`campaignRequiresApproval`) to external actions;
`EXTERNAL_ACTIONS_ENABLED` is `false` in M6 so nothing external can run. Specialist agents (M7) plug
in as tools/handlers; conversation state, assessments and usage are already persisted per campaign.
A failing tool returns an error result to the model and never fails the turn.

## 11e. Agent orchestration and Activity (M7)

**Central orchestrator.** The M6 turn stays the only assistant the user talks to. Per request it
selects specialists (`routeSpecialists`, `packages/agent/src/specialists.ts`): Context always, the
others only when the request asks for their work (word-bounded cues; matching or applying to roles
also brings in Discovery) — never all of them. The selection (1) limits the tools offered in the
tool phase to those the selected specialists declare (`toolAccess`), (2) is told to the model as a
WORK PLAN system message (what will run in the background, what is not available and must not be
claimed), and (3) is recorded with the reply by `private.record_agent_execution` in the same
transaction.

**Specialist registry.** All nine spec roles are defined with responsibility, inputs, outputs,
permission (`read` or `draft_only` — none may act outside ZUILT), tool access, failure handling,
context boundary and the milestone that delivers them. Runnable in M7: **Context** (re-reads the
scope and evaluates requirements), **CV intelligence** (readiness and extraction state of the CVs in
scope, CV facts confirmed / awaiting review) and **Portfolio** (sources and projects; in a campaign
only reuse-authorised projects). They analyse the user's real records deterministically — no AI call,
no fabricated output. Discovery, Research and Matching became runnable in M8 (§11f). Application, Communication (M9) and
Follow-up (M10) are recorded as `unavailable` with plain copy; nothing is queued for them. The SQL
function `private.agent_specialist_runnable` is the authority on what may be queued, so a client can
never queue an unavailable specialist or write a result.

**Background execution.** `record_agent_execution` inserts the `agent_executions` row, one
`agent_execution_steps` row per selected specialist and one `background_jobs` row
(`agent.specialist`, idempotency key `agent.specialist:<stepId>`) per runnable step. The worker
claims jobs, and `createSpecialistJobHandler` (`packages/agent/src/orchestration.ts`) runs the
specialist **as the requesting member** (`withUserContext`, RLS, the conversation's scope — the same
boundary the central assistant has), bounded by a 30 s timeout. Results are written only by the
worker under the job's lease (`private.record_agent_step_result`), so a re-claimed job cannot be
written twice and members cannot forge specialist output.

**Failure isolation.** One job per step: a failing specialist is retried with backoff, then only its
step becomes `failed` (`close_agent_step_for_job`); the others continue. A member who lost access
fails the step permanently with `access_revoked`; a deleted conversation cancels its jobs at claim
time (`target_gone`). `private.settle_agent_execution` derives the execution status: `queued` →
`running` → `completed` (all runnable steps done), `partially_completed` or `failed`. Every plan,
specialist completion/failure and finished execution is audited.

**Progress reporting.** `agent_executions` / `agent_execution_steps` have RLS: readable only by the
member who asked (still a member); `background_jobs` is not readable by API roles at all. The reply's
payload carries `orchestration.executionId`; `ConversationDetail.executions` carries live status, and
the chat shows the work plan under the reply and refreshes every 4 s while work is open. `/app/activity`
(and `GET /api/workspaces/:id/agent/executions`) lists the member's runs with each step's status and
summary, refreshing while work is open and saying so when nothing has started for two minutes (worker
not running). Specialists' internal reasoning is never stored or shown.

**Usage and limits.** M7 specialists make no AI calls; enqueueing is bounded by the M6 AI-turn limits
(at most three runnable steps per turn). Specialists that call AI in later milestones must use the
`ai_usage_events` ledger and `begin_ai_call`-style limits. From M8, campaign `lastExecutionAt` comes from the
latest discovery run.

## 11f. Opportunity discovery and research (M8)

Code: `packages/opportunities` (`search.ts`, `normalize.ts`, `matching.ts`, `pipeline.ts`,
`service.ts`, `worker.ts`), runners in `packages/agent/src/specialist-runners.ts`, routes in
`packages/api/src/routes/opportunity-routes.ts`, component `opportunities.tsx` on the campaign page.
Schema: §7.6.

**Pipeline (spec §8).** Campaign target → up to 3 search queries (≤30 results) through the
`SearchProvider` adapter (`SerperSearchProvider`; `UnconfiguredSearchProvider` → run
`not_configured`) → validate the URL (SSRF policy, http(s), looks like a job listing) → read the
listing page with the M4 Firecrawl fetcher when configured and robots.txt allows (≤8 pages, 1 s gap
per host) → normalise (only what the source states; missing fields stay null) → dedupe in SQL per
campaign (canonical URL key, title+company fingerprint; repeats attach as `opportunity_sources`) →
exclude excluded companies/industries → score → store with provider, source URL, retrieval method
and time. Invalid or unverifiable results are counted with a reason, never stored or "repaired".
Listings read only from a search snippet are marked `unverified`.

**Matching (spec §9).** Rule-based only — no AI model is involved in M8. `scoreOpportunity` compares
the listing with the campaign (role, location, arrangement, type, salary, skills, experience) and the
user's confirmed skills, and returns a score with an explanation: what matches, listing requirements the user's confirmed
information covers or misses, weaknesses, criteria the listing does not state (left out of the score,
never guessed), a recommendation (pursue / consider / skip) and a confidence. Stored as method `rules` and shown as
"Rule-based estimate" with a disclaimer. AI-assisted matching is deferred (deferred.md).

**Company research.** Search results about up to 5 companies per run (fresh for 14 days), stored as
source-attributed, unverified notes per workspace.

**Execution.** A manual request (`POST …/opportunities/discover`) queues an `opportunity.discovery`
job; the agent's Discovery specialist runs the same pipeline inside its step. Both run in the worker
**as the requesting member** (reads under RLS) and write only under the job lease; a member who lost
access ends the run with `access_revoked`. Research and Matching specialists re-run research and
re-score existing opportunities. Discovery makes no AI calls, so nothing goes on the
`ai_usage_events` ledger in M8; its cost is bounded by the SQL request limits and pipeline caps.

**UI.** The campaign page's Opportunities panel lists active / dismissed / all opportunities
(shortlisted first, then by score), the latest run with its counts, source links with retrieval
time, the match explanation, company research notes, and actions to run discovery and shortlist or
dismiss. Campaign cards show real opportunity counts and the last run.

## 11g. Applications and approvals (M9)

- **Package `@zuilt/applications`**: `model.ts` (pure, used by the web app), `grounding.ts`,
  `generation.ts`, `schemas.ts`, `errors.ts`, `service.ts`. Routes in
  `packages/api/src/routes/application-routes.ts`.
- **Campaign context.** Every draft reads `getCampaignContext()` for the application's own campaign:
  verified/user-provided profile facts, that campaign's facts and user-written context, and
  reuse-authorised portfolio projects. Facts from the application's CV version are listed first.
- **Grounding.** The model must cite source references for every statement about the applicant;
  `grounding.ts` decides deterministically what stays (numbers in the cited sources, skills in the
  user's records, names in the records or the opening's own title/company/location, no uncited
  first-person claims; strict citation for summaries and answers). Removed statements are stored with
  reasons and shown. Greetings, subjects, sign-offs and signatures are never written by the model.
  The listing and the user's note are fenced as untrusted data in the prompt.
- **Approvals.** `private.request_application_approval` binds an approval to the exact latest drafts
  (and CV version) via hashes, applies `private.approval_decision` (mirror of
  `campaignRequiresApproval`, parity-tested) and records who/when/why. **Autopilot** (`limited` /
  `full`) authorises automatically only while the campaign is active, the person who enabled it is
  still owner/admin, and (limited) the action and destination are allowed and fewer than the daily
  cap of actions were approved for the campaign in the last 24 h (counted under the campaign lock).
  Every automatic approval writes `approval.requested` + `approval.auto_authorized` to the audit log.
  New draft versions or CV changes supersede open approvals; applied/withdrawn cancel them.
- **No external execution in M9.** `execution_status` stays `not_started`; M10's executor must re-check
  the approval, hashes and Autopilot conditions inside its own transaction and execute once per
  approval id.
- **Specialists.** Application (prepares up to 2 shortlisted openings with CV tailoring + cover
  letter) and Communication (outreach drafts) run in the worker as the requesting member through the
  same services; they never request or grant approvals.

## 11h. Integrations and durable execution (M10)

- **Package `@zuilt/integrations`**: `google-oauth.ts` (authorisation URL with `gmail.send` only,
  PKCE S256, code exchange that requires the send scope and a refresh token, refresh, revoke; HTTP
  through an injectable `fetch`), `gmail.ts` (`users.messages.send`, outcome classification),
  `mime.ts` (UTF-8 RFC 5322 builder, header-injection safe, threading headers), `compose.ts`
  (exactly the approved text), `crypto.ts` (`TokenCipher`, AES-256-GCM with associated data binding
  each ciphertext to member, workspace and purpose), `connections.ts` (status, connect, callback,
  disconnect), `execution.ts` (the `approval.execute` job handler), `runtime.ts`
  (`gmailRuntimeFromEnv`, the only place the four variables are read), `testing.ts` (TEST-ONLY
  `FakeGoogle`). Routes in `packages/api/src/routes/integration-routes.ts`.
- **Connection.** Per member and workspace, send-only; never a sign-in method, never reads mail.
  Connect stores the state's hash and the encrypted verifier; the callback consumes the state first
  (replays do nothing), exchanges the code, checks the scope, stores the encrypted refresh token and
  redirects to `APP_URL/app/settings/integrations`. Access tokens live only in memory for one send.
- **At most once.** `begin_approval_execution` re-checks the approval under the campaign,
  application, approval and execution locks (still approved, covered drafts still the latest with
  the approved hashes, `payload_sha256` recomputed, campaign active, Autopilot setter still
  owner/admin or approver still a member, sender still a member and connected), marks the execution
  `sending` and **commits before Gmail is called**. The handler re-checks its lease, sends once and
  records the outcome under a send token. Only definite non-sends (4xx refusals, network errors
  before connecting, rate limits) are retried with backoff; 5xx, timeouts and crashes become
  `outcome_unknown` and are never re-sent. `recover_background_jobs` runs when a worker starts.
- **Reconnect.** `invalid_grant` on refresh (revoked access, or the 7-day expiry of Testing-mode
  OAuth apps) marks the connection `reconnect_required`; the execution waits
  (`waiting_for_connection`, `gmail_reconnect_required`) and is re-queued when the member reconnects.
- **Follow-ups** are `send_followup` approvals with a `scheduled_for`; they are sent in the same
  Gmail thread and can be cancelled until sending starts. Applications sent to an email address are
  marked applied via ZUILT.
- **Web**: Settings → Integrations (`/app/settings/integrations`) shows the member's Gmail status
  with connect / reconnect / disconnect; the application page shows each approval's execution and
  follow-ups.

## 11i. Agent as a personal assistant

Code: `packages/agent/src/assistant/` (`engine.ts`, `tools.ts`, `actions.ts`, `memory.ts`,
`briefing.ts`, `prompt.ts`, `reply.ts`, `turns.ts`), routes in `agent-routes.ts`, UI in
`agent.tsx`, `agent-assistant.tsx`, `assistant-memory.tsx`. Schema: §7.8.

- **Turn** (`runAssistantTurn`, used by both message routes): M6 rate limit → store message →
  context (scope-bounded records under RLS, the member's memory, the briefing, M6 rule checks, a
  stored summary of older messages) → a streamed tool loop (≤5 rounds, ≤4 calls a round, ≤12
  reads, ≤3 actions, ≤5 memories) → grounding (`reviewReply`: statements about the member that no
  record supports are removed and listed, reusing M9's number check) → store reply, queue M7
  specialists, record usage. Tool failures return an error result to the model, never fail the turn.
- **Tools.** Read tools return the member's own records (scope-checked). Action tools never run
  directly: they become `agent_actions` proposals (confirm cards). The database authorises
  immediately when the campaign is on Autopilot and the tool is eligible; campaign create/edit and
  memory deletion always ask. Sending anything outside ZUILT goes through M9
  `request_application_approval` (its own rules); M10 executes. Follow-ups are scheduled with M10's
  `scheduleFollowUp` (and cancelled with `cancelFollowUp`), so they appear with the application's
  follow-ups and wait for approval like any send. Destinations must be typed by the member in the
  conversation. `remember` saves the member's own stated preference immediately
  (shown as a chip with Forget; no confirm card).
- **Streaming and Stop.** `GeminiProvider.stream()` (SSE) behind `AiProvider.stream?`;
  `createStreamRoute` answers SSE after all up-front checks; `server.ts` pipes the stream with
  back-pressure and aborts the request signal on disconnect. Stop = `POST …/cancel` (aborts the
  turn's `AbortController` in the per-process `TurnRegistry`) plus closing the stream. What was
  written is kept and marked stopped.
- **Client.** `SseParser` + `createStreamClient` (`lib/client/api.ts`) with outcomes `ok`,
  error envelope, `fallback` (use `POST …/messages`), `interrupted`; `applyStreamEvent` folds
  events into the live reply.
- **Superseded:** the M6 `sendAgentMessage` engine stays in the package for now (no route uses it).

## 12. Security baseline (M1)

- No secrets in the repo: `.env*` ignored except `.env.example`; `pnpm check:secrets` runs in CI.
- Secrets are server-only (env validation blocks `NEXT_PUBLIC_` secrets; `server-only` guards server
  modules from client import).
- Security headers on every response (`nosniff`, `X-Frame-Options: DENY`, referrer and permissions
  policy); `x-powered-by` disabled.
- API responses never include stack traces, driver errors or configuration values.

## 13. CI

`.github/workflows/ci.yml` (push to `main`, all pull requests): install (frozen lockfile) → secret scan
→ format check → lint → typecheck → migrations against a Postgres 16 service container (applied, then
re-run to prove idempotency) → tests including DB integration tests → build → backend smoke
(`--once`) → backend production bundle (`pnpm deploy --prod` + the tsup bundle, as the Dockerfile
builds it, `--once`) → backend API smoke (`/health` and `/api/health` report `ok` and migration
`20261231000000` and `integrations.gmail.configured: false`; CORS preflight `204` for the web origin, `403` for others; protected routes answer
`CONFIG_ERROR` because CI has no Supabase project; cross-site writes to M3–M10 and assistant routes `403`; the Gmail callback
without configuration redirects `303` with `reason=not_configured`; `404` and
`405` envelopes) → web smoke (`next start` **without** `DATABASE_URL`, `NEXT_PUBLIC_API_URL` pointing at
the backend: `/login` and `/register` 200, every `/app*` and onboarding page redirects, `/invite/<token>`
renders "Invitation not found" read through the API, `/api/me` is `404` on the web origin, cross-site
writes to the web's own cookie routes `403`). DB integration suites create and drop their own databases
on the service container.

## 14. Architectural decisions (M1–M10, agent PA)

| Decision                                                                                             | Why                                                                                    | Impact                                                                                                                              |
| ---------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| Next.js route handlers as the backend (M1–M8), services in packages                                  | Spec §17 allows it; kept one deployable early                                          | Services are framework-free, so the backend was extracted without rewrites (next row)                                               |
| Backend API on Rumpty (`@zuilt/api`), web on Vercel calls it with a bearer token (owner, 2026-12-27) | One server holds the database and provider keys; the web app holds no secrets          | Same paths/contract; CORS allow-list; active workspace synced via a response header                                                 |
| API and job worker share one Rumpty service                                                          | Simplest hosting: one service, one deploy, one set of secrets                          | Jobs and requests share one event loop; job concurrency is bounded (`WORKER_CONCURRENCY`); split into two services if load needs it |
| Own migration runner compatible with Supabase CLI history table                                      | CI can migrate a plain Postgres container without Docker-in-Docker or the Supabase CLI | Both tools can be used against the same database                                                                                    |
| Postgres-backed durable queue planned (M10)                                                          | Transactional with app data, no extra infra                                            | Revisit if throughput needs exceed Postgres                                                                                         |
| Zero-dependency logger instead of pino                                                               | Small surface, redaction fully under test, runs in Next and worker alike               | Swappable behind the `Logger` interface                                                                                             |
| M2: user data via direct Postgres under `SET LOCAL ROLE authenticated` + JWT claims (not PostgREST)  | Same RLS as Supabase's Data API; multi-statement transactions; testable on CI Postgres | Connecting role must be able to `SET ROLE authenticated`; verify on the live project (deferred)                                     |
| M2: supabase-js only for Auth; service-role key unused                                               | Least privilege: nothing in M2 needs to bypass RLS                                     | Key stays optional until a milestone needs admin operations                                                                         |
| M2: all writes to workspaces/members/invitations/audit via `private.*` functions                     | One audited, role-checked write path; no client-writable tenancy tables                | M3 member management adds functions the same way                                                                                    |
| M2: invitations bound to a confirmed email, token hash only                                          | A leaked link alone cannot add an unknown account; a DB leak reveals no usable tokens  | Invitee must sign in with the invited address                                                                                       |
| M2: Next 16 `proxy.ts` for session refresh, checks repeated server-side                              | Proxy is optimisation only; pages, layouts and API routes enforce access themselves    | No security dependency on proxy matchers                                                                                            |
| M3: active workspace stays a membership-checked cookie (not a URL segment)                           | Keeps M2's contract; switching needs no route changes; every read re-checks membership | One active workspace per browser, not per tab                                                                                       |
| M3: last-owner rule enforced three times: function check, workspace row lock, deferred trigger       | Business rule must hold under concurrency and for privileged writes                    | Account deletion of a last owner is allowed and leaves the workspace ownerless (deferred.md)                                        |
| M3: admins manage admins and members; only owners manage owners; co-owners allowed                   | Spec gives roles but no matrix; this is the least-surprising split                     | Matrix documented in §7.2; changing it means a migration plus the permission module                                                 |
| M4: CV storage calls run with the user's access token, not the service-role key                      | Bucket RLS decides every upload/read/delete; least privilege                           | Needs `getAccessToken()` on the gateway; live signing semantics verified later (deferred.md)                                        |
| M4: browser uploads straight to Storage via a signed URL; server verifies the stored bytes after     | No large bodies through the app; the declared type is never trusted                    | Upload is a 3-step flow (start → PUT → complete); pending versions expire after 30 min                                              |
| M4: extraction is synchronous in the request for now                                                 | No durable queue yet (M10); runs are claimable/stale-safe and transactional            | Long CVs hold a request up to the model timeout; moves to the worker in M10                                                         |
| M4: grounding filter after structured output                                                         | Spec: never invent facts; model output is not trusted                                  | Paraphrased descriptions are dropped (only verbatim text is kept); users can add their own                                          |
| M4: portfolio suggestions are stored but are not profile data until confirmed                        | A paid fetch/extraction is not lost on reload; consent stays explicit                  | `portfolio_projects.status` and fact verification carry the distinction                                                             |
| M4: own SSRF-safe client for robots.txt + Firecrawl for page content (final URL re-checked)          | Firecrawl renders JS pages; our client enforces address policy where we connect        | Firecrawl's own fetches are outside our network; only its reported final URL can be checked                                         |
| M5: campaign writes take a jsonb field object with allow-listed keys                                 | ~20 optional fields; partial updates without 20 positional parameters                  | Unknown keys and type errors are refused in SQL as `invalid_campaign`                                                               |
| M5: campaign facts live in `professional_facts` with `scope = 'campaign'`                            | One fact model (categories, value schemas, verification) for identity and campaigns    | Identity reads/writes must filter scope; enforced in SQL and covered by tests                                                       |
| M5: archived campaigns are read-only; delete only when not active; restore returns to paused         | Spec's "execution safety rules" before executions exist                                | M7/M10 extend delete/archive with running-execution checks                                                                          |
| M5: automation permission recorded per campaign; enforcement deferred to M9/M10                      | Owner decision; spec §11 allows a clearly defined, safe automation permission          | `campaignRequiresApproval` is the single decision point; full/limited need owner/admin                                              |
| M6: conversations private to their owner; clarifications member-visible                              | Chats are personal; answers land in shared campaign/profile records anyway             | Another member's answer satisfies the same campaign question; their chat stays private                                              |
| M6: rule-based checks run with or without AI and are labelled as rules                               | Spec §6: never assume; works honestly without a key                                    | AI adds questions/suggestions on top but cannot remove a rule finding or change the save scope                                      |
| M6: tool phase then structured call                                                                  | The provider cannot combine tools and `responseSchema` in one request                  | Up to 3 AI calls in a workspace turn, 1 in a campaign turn; all recorded in `ai_usage_events`                                       |
| M6: rate limits in SQL on a ledger table                                                             | Works across serverless instances; deleting chats cannot reset it                      | Limits are constants in the migration (change = new migration); mirrored in `AGENT_RATE_LIMITS`                                     |
| M6: AI suggestions need a verbatim quote from the user's own messages                                | Same grounding rule as M4; prompt injection cannot create facts                        | Paraphrased preferences are dropped; users can still state them or answer questions                                                 |
| M5: `@zuilt/campaigns/model` subpath for pure rules                                                  | Client components need labels/rules without bundling the DB service                    | Keep `model.ts` free of server imports                                                                                              |
| M7: Postgres queue (`background_jobs`) built now, not in M10                                         | Spec requires specialists to run in the background; owner chose a Postgres queue       | M10 adds job types, user cancellation and scheduling on the same table                                                              |
| M7: one job per specialist step; specialists read as the requester                                   | Failure isolation and the same RLS/scope boundary as the assistant                     | The worker's DB role must be able to `set role authenticated` (true for Supabase `postgres`)                                        |
| M7: which specialists are runnable is decided in SQL                                                 | Clients cannot queue unavailable work or forge results                                 | Adding a runnable specialist = new migration + runner + test                                                                        |
| M7: specialists in M7 are deterministic analyses of the user's records                               | Honest output without an AI key; no fabricated discovery                               | Richer (AI) analysis arrives with the milestones that need it, on the usage ledger                                                  |
| M8: search behind an adapter (Serper first), pages through the M4 SSRF/robots-safe fetcher           | Swappable providers; one audited network policy for every page we read                 | Without keys discovery says "not configured"; listings from snippets are `unverified`                                               |
| M8: dedupe in SQL inside the lease-checked writer                                                    | Holds under concurrent runs and retries                                                | Duplicate counts and extra source URLs are exact per campaign                                                                       |
| M8: matching is rule-based and labelled so                                                           | Explainable, works without an AI key, never presents guesses as facts                  | AI-assisted matching later must use `@zuilt/ai` and the usage ledger                                                                |
| M8: discovery requests rate limited in SQL                                                           | Each run triggers paid external searches                                               | Limits are migration constants                                                                                                      |
| Agent PA: action tools become DB-authorised proposals (confirm cards); Autopilot decided in SQL      | "Ask first" by default; Autopilot must not be forgeable by the model or the client     | A new action tool needs code + (if Autopilot-eligible) a migration changing `agent_action_autopilot_eligible`                       |
| Agent PA: external sends stay M9 approvals, never agent actions                                      | One approval path with hashes and Autopilot rules; M10 executes once                   | The agent can only request approval; it cannot send                                                                                 |
| Agent PA: streaming over SSE on the existing HTTP server, Stop via a per-process registry            | No extra infrastructure; the backend is one Rumpty service                             | With several instances the explicit cancel needs sticky routing or a shared store (connection close still cancels)                  |
| M10: Gmail send-only (`gmail.send`), per member, tokens encrypted by the backend                     | Owner scope; least privilege; a database leak reveals no usable token                  | Losing `ENCRYPTION_KEY` forces reconnects; gmail.send needs Google verification for production                                      |
| M10: commit "sending" before calling Gmail; unknown outcomes never retried                           | An email must never go out twice                                                       | A crash mid-send asks the member to check their Sent folder instead of re-sending                                                   |

## 15. Deployment

The web app and the backend deploy separately:

- **Web — Vercel.** Project Root Directory `apps/web`, framework preset Next.js; Vercel installs the
  pnpm workspace from the repository root (frozen lockfile). Variables: `APP_ENV=production`,
  `APP_URL` (https), `NEXT_PUBLIC_API_URL` (the backend's https URL), `NEXT_PUBLIC_SUPABASE_URL`,
  `NEXT_PUBLIC_SUPABASE_ANON_KEY`. The web app has **no** database or provider keys: `DATABASE_URL`,
  `DATABASE_SSL`, `GEMINI_API_KEY`, `GEMINI_MODEL`, `FIRECRAWL_API_KEY`, `SERPER_API_KEY` (and
  `SUPABASE_SERVICE_ROLE_KEY`) are not read there and should be removed from the Vercel project.
  Liveness: `/api/health/live`.
- **Backend — Rumpty.** One web service for `apps/worker` (the API and the job worker in one
  process), defined by `render.yaml` (`type: web`, `healthCheckPath: /health`) and buildable with the
  root `Dockerfile` (node:22-slim, pinned pnpm, production-only dependencies next to the tsup bundle).
  Variables: `APP_ENV=production`, `APP_URL`, `CORS_ALLOWED_ORIGINS` (the web app's exact https
  origin(s)), `DATABASE_URL`, `DATABASE_SSL=require`, `NEXT_PUBLIC_SUPABASE_URL`,
  `NEXT_PUBLIC_SUPABASE_ANON_KEY` (token verification and storage as the user), `GEMINI_API_KEY`,
  `GEMINI_MODEL`, `FIRECRAWL_API_KEY`, `SERPER_API_KEY`, and for Gmail (M10) `GOOGLE_CLIENT_ID`,
  `GOOGLE_CLIENT_SECRET`, `GOOGLE_OAUTH_REDIRECT_URI`, `ENCRYPTION_KEY` (see
  [gmail-setup.md](gmail-setup.md); `APP_URL` must be the web app's URL); `PORT` is set by Rumpty. Secrets are declared
  `sync: false` (values are entered in Rumpty, never committed). Without `DATABASE_URL` (development)
  the API reports `degraded` and the worker idles.
- **Migrations are a manual step**, never run by CI or by either deployment:
  `DATABASE_URL=… DATABASE_SSL=require pnpm db:migrate` from a trusted machine. The runner is
  idempotent (applied versions are skipped).

## 16. One-flow chat (2026-12-29, phase 1)

The web app is now one chat; see [product-flow.md](product-flow.md) for what the member sees.

**Web (`apps/web`).**

- Shell (`components/app-shell.tsx`): slim sidebar with New chat, Recent chats
  (`components/recent-chats.tsx`, loaded in the browser after paint from
  `GET …/agent/conversations?limit=40`, reloaded on navigation and on the `zuilt:chats-changed`
  window event), Settings, Billing, workspace switcher and sign-out; below `lg` a top bar (menu +
  New chat) and a drawer. Chat pages fill the screen; other pages use a padded column.
- Navigation (`lib/navigation.ts`): `NAV_ITEMS` = Settings, Billing. `REMOVED_PAGES` lists old URLs;
  `next.config.ts` redirects them (temporary redirects) to `/app/agent` (Integrations →
  `/app/settings/integrations`). `/app` redirects to `/app/agent`. Removed: `app/app/{activity,
applications, campaigns, cv-library, profile, [section]}` and components `activity.tsx`,
  `applications.tsx`, `campaigns.tsx`, `campaign-card.tsx`, `opportunities.tsx`,
  `profile-editor.tsx` (`firstError` moved to `lib/client/api.ts`). `cv-library.tsx` and the
  onboarding CV step were removed in phase 2 (§17). Billing is a plain page (`app/app/billing`).
- Chat (`components/agent.tsx`, `agent-assistant.tsx`): messages only, one status line while
  working, confirm cards for actions waiting for an OK (one line once settled). Every message is
  wrapped in an error boundary so one bad message cannot take the thread down. A new chat creates
  the conversation and becomes the thread in place (`history.replaceState`), no second fetch. A
  thread opened while a reply is running polls every 2 s until it is saved.
- Thread page (`app/app/agent/[conversationId]/page.tsx`): reads the thread on the server with a 4 s
  limit; on any failure but `NOT_FOUND` it renders `AgentThreadLoader`, which loads it in the
  browser with retries and a Try again button. `backendCall` now has a timeout (default 15 s).
- New-chat page reads nothing but the viewer (shared with the layout via React `cache`).
- `ClientConfig` pings the backend's `/health` once per page load (`warmBackend`), and
  `.github/workflows/keep-warm.yml` pings it every 10 minutes, so Rumpty is awake when a member
  arrives.

**Assistant turn (`packages/agent/src/assistant/engine.ts`).**

- After the rate-limit check, the thread read + message insert, the member's records/checks,
  memory (40 most recent) and — on a new chat only — the briefing are read in parallel.
- Events: `start`, then `status` "Reading your profile…", "Thinking…", "<lookup>…" before each
  read tool.
- Model calls ask for low thinking (`GenerateRequest.thinking = 'low'` →
  `thinkingConfig`: `thinkingBudget` 0/128 on 2.5 models, `thinkingLevel: 'low'` on newer ones;
  if the model answers 400 the request is retried once without it).
- The opening context no longer carries the WORK PLAN block; the long-thread summary is written
  after the reply (fire-and-forget) and used from the next turn on.
- Per-phase timings (`stored`, `context`, `model_start`, `first_text`, `done`, ms from turn start)
  are logged with `assistant turn completed` (`timingsMs`), no message content.

**API (`packages/api`).** Token verification cache (`cachingVerifier` in `auth.ts`); conversation
detail reads in parallel and tolerates a checks failure; conversation list `limit` + `running`.

**Confirm → reload "Something went wrong".** Not reproduced locally: the same sequence (stream →
confirm → reload, with the background step run, with every campaign field filled) answers 200 and
renders, and is now covered by tests. The live error was the app error boundary after the server
read of the thread failed. The fix makes that path impossible to end on: the thread page no longer
throws on a failed read (browser fallback with retry), the API detail no longer fails when the
checks fail, server reads time out instead of hanging, and each message renders inside its own
boundary. If it recurs, the server log line `thread not loaded on the server` names the cause.

## 17. One-flow chat, phase 2: CV in the chat (2026-12-29)

- **Web.** `lib/client/cv-upload.ts`: `cvFileProblem` (PDF/DOCX by name, ≤10 MB, not empty),
  `attachCv` (`POST …/cvs/uploads` → `PUT` to the signed storage URL → `…/complete` →
  `…/use`, reporting each step), `attachedCvMessage`. `components/agent.tsx`: a paperclip in the
  composer and drop-anywhere on the chat column; in a thread the upload shows as a user bubble with
  one status line, then the message "Attached my CV “file”." is sent as a normal turn; on an empty
  chat the conversation is created first and the thread attaches on mount.
- **API / identity.** `useCvVersion` (`packages/identity/src/pipeline.ts`): extraction (if
  configured and not yet succeeded), then `private.review_professional_fact(id, 'accept')` for each
  `ai_extracted_unverified`, non-rejected, non-campaign fact of the version in one transaction — the
  same audited path as a manual review. Reading failures are returned (`extraction: failed`,
  `reason`), never thrown as errors to the chat. CV structuring runs with low model thinking.
- **Assistant.** The prompt has a CV block (summary + 2–3 bullet plan, location rule: chat > CV city >
  ask once, never ask for confirmation); the first status line says "Reading your CV…" for such a
  turn.
- **Onboarding.** `/onboarding/cv` marks the step done (`POST /api/onboarding/cv {action:"skip"}`)
  and redirects to the chat; onboarding is one step (workspace).

## 18. One-flow chat, phase 3: campaign = chat (2026-12-30)

- **One campaign per chat.** `agent_conversations.campaign_id` (M6) is now set by the assistant:
  `private.link_agent_conversation_campaign(conversation, campaign)` links a chat that has none to a
  campaign no other chat holds. A linked chat is "campaign scope" for the assistant from then on.
- **Chat-campaign tools** (`chatCampaign: true` in `packages/agent/src/assistant/tools.ts`):
  `create_campaign`, `update_campaign`, `run_campaign`, `set_campaign_status`. The database
  (`private.agent_action_chat_campaign`, used by `propose_agent_action`) authorises them at once
  when they act on the chat's own campaign (or create it); they are still `agent_actions` rows and
  audited (`agent.action_chat_campaign`, `agent.action_succeeded`). The assistant can never set a
  campaign's automation.
- **Location rule** (`chat-campaign.ts`): `resolveSearchLocation` — chat location > CV city
  (`cvLocation`: contact location, preferred location, current job) > remote-only > unknown (ask
  once; the run is not started).
- **Runs and reports.** A run is an M8 discovery request (`requestOpportunityDiscovery`). The
  discovery job handler takes an `onFinished` hook; the worker uses it to post a notice into the
  campaign's chat as the requester (`reportToCampaignChat`, RLS: only the chat's owner). Reporting
  never fails a run.
- **Sidebar.** `GET …/agent/conversations` already returns `campaign {id, name, status}`; the web
  shows green (active or replying) / grey (paused) and a ⋯ menu using the existing rename (`PATCH`)
  and delete (`DELETE`) routes. Deleting a chat pauses its active campaign first.

## 19. One-flow chat, phase 4: find and email (2026-12-30)

- **Targets** (`packages/opportunities/src/contacts.ts`, `pipeline.ts`): `runDiscovery` takes
  `targets: { location }` (set by the worker's `findTargets`). Extra gig query; Serper places
  (`SearchProvider.places?`, optional) near the location; `target_kind` job/gig/business; contact
  email only from fetched page text (`extractEmails`, `pickContactEmail`; same site as the company).
- **Outreach** (`packages/agent/src/assistant/outreach.ts`): `runCampaignOutreach` ranks candidates,
  skips contacted companies/addresses, creates the application, writes the grounded M9 outreach draft
  and calls `requestApproval` (M9). Autopilot approval and sending stay in the database and the M10
  queue; this module never sends. Without Gmail it stops at drafts.
- **Guardrails in SQL** (trigger `approvals_email_guardrails` → `private.enforce_email_guardrails`):
  daily limit per workspace (`workspaces.daily_email_cap`), one per company, no repeat addresses.
  They hold for every caller (assistant, worker, API). The opt-out line is appended by
  `composeApprovalEmail` (integrations) when the email is built for sending.
- **Reporting**: the discovery job's `onFinished` hook → `afterCampaignSearch` posts one notice
  (search + emails) in the campaign's chat; `get_outreach_status` tool + `sentTodayLine` for questions.
- **Scheduling**: the worker ticks hourly `private.request_due_campaign_runs` (service role only):
  active chat campaigns not run for 20 h get an M8 run as the chat's owner.

## 20. One-flow chat, phase 5: Autopilot default and manual approval (2026-12-30)

- **Default**: trigger `campaigns_autopilot_default` (before insert) turns the column default
  (`approval_required`, no setter) into `full` set by the workspace owner. An explicit mode from
  `createCampaign` is applied right after (`set_campaign_automation`), so Ask first on request wins.
- **Override**: `workspaces.manual_approval`. `private.approval_decision` checks it right after the
  status/action checks, so M9 approval requests and the M10 send-time re-check agree.
  `private.propose_agent_action` checks it for assistant Autopilot. In TypeScript,
  `approvalDecision(campaign)` reads `campaign.manualApproval` (part of `CampaignView`).
- **UI**: `EmailDraftCard` reads `payload.outreach.items` of a search-report notice (status
  `awaiting_approval`), loads the application (`GET …/applications/:id`) and uses the M9 routes:
  `POST …/approvals/:id/decision`, `POST …/approvals/:id/cancel`, and for Edit `POST
…/applications/:id/documents` then `POST …/applications/:id/approvals`.
