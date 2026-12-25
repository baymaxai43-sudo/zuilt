# Implementation log

Newest first. One entry per milestone (or significant change), listing exact files, migrations and tests.

## Current status (resume here)

| Milestone                                | Status                      | Merged as             |
| ---------------------------------------- | --------------------------- | --------------------- |
| M1 Foundation and architecture           | Done                        | PR #1 (`3590fe0`)     |
| M2 Authentication and workspace creation | Done                        | PR #2 (`6444ad6`)     |
| M3 Workspace management                  | Done                        | PR #3 (`7e6b4e6`)     |
| M4 Professional identity and CV library  | Done (live checks deferred) | PR #4 (squash-merged) |
| M5 Campaign management                   | **Next**                    | —                     |

**Next step — M5 Campaign management** (spec §3.4, §4.5, §6.3, §18 M5): `campaigns` and
`campaign_context` tables with RLS (same private.* write pattern), campaign CRUD/archiving, campaign-
scoped context records (never promoted to the identity automatically), CV association through a
`campaign_cvs (campaign_id, cv_id)` join table (hook described in architecture §11b), portfolio reuse
through `listReusablePortfolioProjects` (only sources with `reuse_authorized`), the Campaigns section
replacing its placeholder, and campaign-scoped `professional_facts.scope` with a campaign FK.

**Blocked on the owner (not on code):** `DATABASE_URL` for the live project `cjwzzcxmvfhkpirogrsb`
(then `pnpm db:migrate` applies M1–M4, including the `cv-files` bucket and storage policies),
`NEXT_PUBLIC_SUPABASE_ANON_KEY`, `GEMINI_API_KEY`, `FIRECRAWL_API_KEY`, and a hosting target. See
[deferred.md](deferred.md) for every deferred live test.

## 2026-12-25 — M4 Professional Identity and CV Library

**Inspected first:** spec §3.3, §4.6, §6.3, §6.4, §7, §15, §16, §18 (M4), §19; `docs/*`; M1–M3 on
`main` (7e6b4e6). No `DATABASE_URL`, `GEMINI_API_KEY` or `FIRECRAWL_API_KEY` was available, so nothing
ran against the live project or paid APIs; no other Supabase project was touched.

**Delivered**

- Migration `20261225300000_identity_cv_library`: tables `professional_identities`,
  `professional_facts`, `cvs`, `cv_versions`, `portfolio_sources`, `portfolio_projects` (RLS on all,
  member SELECT only, no write grants, composite workspace FKs, honesty constraints on verification /
  confidence / source); 21 role-checked `private.*` operations + internal helpers; audit entries for
  every change; private `cv-files` bucket (10 MiB, PDF/DOCX) and `storage.objects` policies (read by
  members, insert only to the caller's own unexpired pending path, delete only unreferenced objects,
  no update). CI shim gained a minimal `storage` schema.
- `packages/ai`: real Gemini `generateContent` with structured output, timeouts, typed
  `AiProviderError` reasons, key never serialised.
- `packages/config`: `FIRECRAWL_API_KEY`, `FIRECRAWL_API_URL`; `portfolioFetch` in the configuration
  status; `NEXT_PUBLIC_*FIRECRAWL*` refused; `CURRENT_MILESTONE = 'M4'`.
- `packages/identity` (new): `facts.ts` (15 categories, value schemas), `files.ts` (MIME/magic bytes,
  DOCX structure, limits), `text-extraction.ts` (pdf.js via `unpdf`, DOCX via `fflate`),
  `extraction/structure.ts` + `grounding.ts` (prompt-injection hygiene, response schemas, grounding),
  `portfolio/{ip,url,safe-fetch,robots,fetcher}.ts` (SSRF protection, robots.txt, Firecrawl adapter),
  `storage.ts` (Supabase Storage REST adapter acting as the user), `service.ts` (RLS reads/writes),
  `pipeline.ts` (upload → verify → text → extract; portfolio fetch → extract; delete), `errors.ts`,
  `schemas.ts`, `testing.ts` (TEST-ONLY stub AI provider, memory storage, test adapter, PDF/DOCX
  builders).
- `packages/workspaces`: `finishCvOnboarding` (`skip` | `uploaded`), `cvStepInput` accepts `uploaded`.
- Web: `AuthGateway.getAccessToken()`; `WebServices.identity()` (AI, portfolio, per-user storage);
  `lib/server/identity-routes.ts` with 19 handlers and 15 route files under
  `api/workspaces/[workspaceId]/{profile,cvs,portfolio}`; pages `/app/cv-library` and `/app/profile`;
  components `cv-library.tsx`, `profile-editor.tsx`, `onboarding-cv.tsx`; onboarding CV step now uploads
  or skips; navigation: CV Library is live (profile highlighted under it); CI web smoke extended.
- Dependencies: `unpdf` 3.1.0, `fflate` 0.8.4 (identity); `unpdf` is a server external package.
- Docs: architecture (§2, §3, §7.3, §9, §11b, §13, §14), api (M4 section), deferred, README,
  `.env.example`.

**Tests (Vitest), 279 total (+119):** errors 9, logger 9, config 12, ai 10, db 9 unit + 5
integration, worker 5, workspaces 13 unit + 40 integration, identity 95 unit (files/text 9, SSRF 74,
extraction parsing 9, storage adapter 3) + 13 DB integration, web 9 health + 22 units + 4 navigation

- 5 Supabase gateway + 8 M2 + 6 M3 + 5 M4 route integration. 77 run against Postgres when
  `TEST_DATABASE_URL` is set.

M4 DB coverage: no direct writes on any new table and internals not executable; every public table has
RLS; facts add/edit/delete with validation; cross-workspace access to facts/CVs/versions/portfolio is
404 at service and SQL level; upload → verify → text → versions (v2 becomes current, originals kept);
type-mismatched file rejected and its object deleted; missing upload leaves state unchanged; extraction
not configured changes nothing; extraction stores grounded unverified suggestions with source labels;
accept / correct (original kept) / reject; re-extraction keeps reviewed facts and never re-suggests
rejected or corrected values; **failed extraction (provider error, malformed output, DB failure
injected mid-batch) leaves every existing fact byte-identical**; concurrent extraction refused; CV
update/delete permissions (member cannot delete others' CVs), accepted facts survive CV deletion,
storage-removal failure reported; storage policies (upload only to own pending path, expired path
refused, live objects undeletable, no overwrite, members read, private 10 MiB bucket); portfolio URL
validation, honest not-configured, robots unreachable → recorded failure, fetched-only when AI is off,
suggestions → confirm → reuse consent (members 403).

SSRF unit coverage: 28 refused and 5 allowed address forms (IPv4 private/loopback/link-local/metadata/
CGNAT/multicast/reserved, IPv6 loopback/ULA/link-local/multicast/mapped/compatible/NAT64/6to4/Teredo/
documentation, zone ids); 22 URL policy cases (schemes, credentials, ports, decimal/octal/hex IP
literals, IPv6 literals, internal names, length); DNS checks (mixed public/private answers refused);
a local HTTP server proves connection pinning, redirect re-validation (to a private host and to the
metadata IP — the internal endpoint is never hit), redirect/size/time limits; robots.txt groups, wildcards
and status handling; final-URL re-check after the adapter; Firecrawl request shape and failure mapping.

**Verified locally:** format, lint, typecheck, all tests against Postgres 17, production build,
migrations on a fresh database (and re-run); `next start` smoke against a local fake Supabase Auth +
Storage API that enforces the bucket policies via SQL: register → workspace → onboarding CV page offers
upload → signed upload → PUT → complete (pdf.js text extraction inside the Next runtime) → extract
answers 503 not configured → DOCX new version becomes current → fake PDF rejected and its object
removed → signed download link → rename/describe/roles → onboarding finished as `uploaded` → add fact →
SSRF URL refused → portfolio fetch 503 not configured → `/app/cv-library` and `/app/profile` render →
outsider gets 404 → delete CV removes all stored objects. The only server log errors were the two
expected 503 "not configured" answers.

**Issues found and fixed during M4:** storage DELETE also evaluates the SELECT policy, so the read
policy now covers every object of the member's workspace (caught by the storage-policy test); the
re-extraction de-duplication now also respects rejected and user-corrected values (caught by the review
test); pdf.js options adjusted to the bundled version (`isEvalSupported` no longer exists).

## 2026-12-25 — M3 Workspace Management

**Inspected first:** spec §3.2, §4.1, §4.2, §4.7, §15, §16, §18 (M3), §19; `docs/*`; M1+M2 on `main`
(6444ad6). A live ZUILT Supabase project now exists (`cjwzzcxmvfhkpirogrsb`), but no `DATABASE_URL`
was provided, so nothing was migrated or run against it; no other Supabase project was touched.

**Delivered**

- Migration `20261225200000_workspace_management` (no new tables): `private.rename_workspace`,
  `delete_workspace`, `change_workspace_member_role`, `remove_workspace_member`, `leave_workspace`,
  `transfer_workspace_ownership` (granted to `authenticated`); internal `lock_workspace_for_change`
  (row lock + membership/role check), `count_workspace_owners`; deferred constraint trigger
  `workspace_members_keep_owner` (`private.enforce_workspace_has_owner`) so no workspace is ever left
  without an owner; audit entries for rename, delete, role change, removal, leave, transfer.
- `packages/workspaces`: `permissions.ts` (role matrix: `permissionsFor`, `roleChangeRefusal`,
  `removalRefusal`, `leaveRefusal`, `assignableRoles`); schemas `switchWorkspaceInput`,
  `renameWorkspaceInput`, `deleteWorkspaceInput`, `changeMemberRoleInput`, `transferOwnershipInput`,
  `emptyInput`; services `listMembers`, `getWorkspaceDetails`, `renameWorkspace`, `deleteWorkspace`,
  `changeMemberRole`, `removeMember`, `leaveWorkspace`, `transferOwnership`; seven new error reasons.
- API (`lib/server/routes.ts` + route files): `POST /api/workspaces/active`, `PATCH|DELETE
/api/workspaces/:id`, `GET /api/workspaces/:id/members`, `PATCH|DELETE
/api/workspaces/:id/members/:userId`, `POST /api/workspaces/:id/leave`, `POST
/api/workspaces/:id/transfer-ownership`; `GET /api/workspaces/:id` gained `details` and
  `permissions` (additive). Leave/delete move or clear the active-workspace cookie.
- UI: app shell with the workspace switcher at the top of the navigation and the full spec §4.2
  navigation (`components/app-shell.tsx`, `components/workspace-switcher.tsx`, `lib/navigation.ts`,
  `app/app/layout.tsx`); responsive sidebar (≥ lg) / top bar + drawer (tablet, mobile); honest
  "coming in milestone Mx" pages for unbuilt sections (`app/app/[section]/page.tsx`, allow-listed);
  `/app/settings` (rename, members with role/remove controls per the matrix, transfer ownership,
  leave, delete with typed-name confirmation; `components/settings-forms.tsx`); `/app/workspaces/new`
  (create from the switcher; `CreateWorkspaceForm` gained `afterCreate`); `Button` `danger` variant;
  client `api()` supports `PATCH`.
- `packages/config`: `CURRENT_MILESTONE = 'M3'`.
- Local untracked `.env` with the live project URL only (anon key and `DATABASE_URL` not stored).
- Docs: architecture (§2, §7.2, §11, §11a, §14), api, deferred, README.

**Tests (Vitest), 160 total (+33):** errors 9, logger 9, config 12, ai 4, db 9 unit + 5 integration,
worker 5, workspaces 13 unit + 22 RLS + 18 management integration, web 9 health + 22 units + 4
navigation + 5 Supabase gateway + 8 M2 route + 6 M3 route integration. 59 run against Postgres when
`TEST_DATABASE_URL` is set.

M3 DB coverage: grants (new operations for `authenticated` only, internals for nobody, `anon` still
only the invite preview); no direct writes; rename/delete by role (owner/admin/member/outsider →
ok/403/404, also checked directly at the SQL layer); delete requires the exact name and removes all
access; members listing isolated per workspace; admin vs owner powers; cross-workspace targets →
`member_not_found` with no side effects; removed members lose access immediately (RLS on workspaces,
members, co-member user rows); leave; last owner cannot leave/demote (also a sole member); the
deferred trigger blocks ownerless states even for a superuser connection; user-account deletion is
not blocked; **concurrent mutual demotion of two owners leaves exactly one owner**; transfer
ownership (atomic, audited, self/already-owner refused); full caller × target × role matrix compared
between `permissions.ts` and the database. Route coverage: 401 on all 8 new handlers; switching
(member ok + cookie, outsider 404 + cookie untouched, strict body); rename 200/403/404, cross-site
PATCH 403, unknown field 400; members list/role change/remove incl. 403/404/409 cases; leave moves
the cookie to the next workspace or clears it; transfer then leave; delete 403/400/200.

**Verified locally:** format, lint, typecheck, all tests against Postgres 17 (embedded), production
build; migrations on a fresh database and re-run (idempotent); `next start` HTTP smoke against a
local fake Supabase Auth server: shell renders all ten nav entries and the switcher, placeholder
section shows its milestone, unknown section 404, create second workspace, switch, settings (owner
vs member views), member cannot rename (403) or switch into a foreign workspace (404), cross-site
PATCH refused, rename, promote, last-owner leave refused, transfer + leave, audit trail order,
delete last workspace → `/app` redirects to onboarding; no server errors logged.

**Issues found and fixed during M3:** none in the shipped code; the plan was adjusted to add the
deferred owner-invariant trigger and the workspace row lock after considering concurrent demotions
(covered by a dedicated test).

## 2026-12-25 — M2 Authentication and Workspace Creation

**Inspected first:** spec §3, §5, §15, §16, §18 (M2), §19; `docs/*`; M1 code on `main` (3590fe0).
No Supabase project exists for ZUILT yet; none was created or touched.

**Delivered**

- Registration, login, logout and sessions with Supabase Auth through `@supabase/ssr`
  (`apps/web/src/lib/auth/{types,supabase-gateway,redirects}.ts`), email-link handlers
  (`app/auth/callback`, `app/auth/confirm`, `lib/server/auth-links.ts`), Next 16 proxy for session
  refresh and fast redirects (`src/proxy.ts`), server-side viewer checks (`lib/server/viewer.ts`).
- Workspace creation, invitations (create / list / revoke / preview / accept by token or by id for the
  invitee's pending list), onboarding gate (`/onboarding` → `/onboarding/workspace` →
  `/onboarding/cv` skip-only stub → `/app`), active-workspace cookie (`lib/server/session.ts`).
- API: `createApiRoute` gained params, cookie jar, same-origin (CSRF) check, `readJson`
  (`lib/api/handler.ts`, `lib/http/cookies.ts`); route factories `lib/server/routes.ts`, bindings
  `lib/server/default-routes.ts`, `lib/server/services.ts`; route files under `app/api/{auth,me,
workspaces,invitations,onboarding}`.
- UI (Tailwind, responsive, no sample data): `/`, `/login`, `/register`, `/onboarding/*`,
  `/invite/[token]`, `/app` (layout + overview), `/app/invite`, `app/error.tsx`;
  `components/{ui,auth-forms,workspace-forms}.tsx`, `lib/client/api.ts`.
- `packages/workspaces` (new): zod input schemas, invitation tokens (32 random bytes, sha256 stored),
  SQL error mapping, RLS-scoped services (`getAccountState`, `requireMembership`, `createWorkspace`,
  `createInvitation`, `listOpenInvitations`, `revokeInvitation`, `previewInvitation`,
  `acceptInvitation`, `listMyInvitations`, `skipCvOnboarding`).
- `packages/db`: `withUserContext` / `withAnonContext` (`src/context.ts`); test helpers
  `@zuilt/db/testing` (`createTestDatabase`, `insertAuthUser`).
- `packages/config`: Supabase URL + anon key required in production; `CURRENT_MILESTONE = 'M2'`.
- CI shim extended (`auth.users.email_confirmed_at`, `raw_user_meta_data`, `updated_at`); CI web smoke
  checks `/login`, `/app` gate and `/api/me` config error.
- Dependencies: `@supabase/ssr` 0.12.7, `@supabase/supabase-js` 2.121, `cookie` 1.1, `zod` (web).
- Docs: architecture (§4, §7, §7.1, §11, §14), api, deferred, README, `.env.example`.

**Migration:** `20261225100000_auth_workspaces` — enum `workspace_role`; tables `users`,
`user_profiles`, `workspaces`, `workspace_members`, `workspace_invitations`, `audit_logs` with FKs,
checks, indexes (one open invitation per workspace/email), `updated_at` triggers; triggers on
`auth.users` (provision + email sync) with backfill; `private.*` helpers and operations (SECURITY
DEFINER, empty `search_path`); RLS on every table with membership/role policies; explicit grants
(no client writes to tenancy tables, `token_hash` not selectable, execute granted per function).

**Tests (Vitest), 127 total:** errors 9, logger 9, config 12, ai 4, db 9 unit + 5 integration,
worker 5, workspaces 8 unit + 22 RLS/DB integration, web 9 health + 22 units + 5 Supabase gateway
(against a local fake Auth API) + 8 route/DB integration. The 35 DB tests run when
`TEST_DATABASE_URL` is set; each suite creates and drops its own database.

RLS/isolation coverage: non-members cannot read another workspace, its members, invitations or audit
log; no API role can insert/update/delete workspaces, memberships, invitations or audit logs, or call
internal helpers; anon reads nothing; profiles are self-updatable on granted columns only; token
hashes are unreadable; invite accept rejects wrong account, unconfirmed email, expired, revoked and
already-used tokens (reuse by another account with the same address), and is idempotent for the
same user; member role cannot invite; onboarding gate states. Route tests: 401 on every protected
route, membership 404s, forged active-workspace cookie ignored, cross-site and non-JSON writes
refused, open redirect refused, full new-registrant invite flow.

**Verified locally:** format, lint, typecheck, all tests against Postgres 17, production build;
migrations on a fresh database; `next start` end-to-end smoke against a local fake Supabase Auth
server (register → gate → create workspace → CV skip → app → invite → invitee registers → preview →
accept → member cannot invite → logout), and without Supabase configured (`/login` notice, `/app`
redirect, `/api/me` → `CONFIG_ERROR`).

**Issues found and fixed during M2:** citext comparisons inside `search_path = ''` functions fell back
to case-sensitive text comparison (caught by the "same address, different case" test) — all email
comparisons in functions are now explicit `lower()`; GoTrue error-code parsing needs the
`x-supabase-api-version` header (fake Auth server corrected to match the real API); the proxy now
reads Supabase variables at runtime instead of relying on build-time inlining.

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
