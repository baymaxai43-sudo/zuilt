# Deferred work, tests and open requirements

Kept current at every milestone (spec §19 rules 11 and 19).

## Deferred tests

| Test                                                                                                                                                                                                                                                                | Why deferred                                                                                                                                                                                                                                                                                       | Planned                                                                                                                                                                                                        |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Migrations against a real Supabase project (`supabase db push` / `pnpm db:migrate` on hosted Postgres)                                                                                                                                                              | No project credentials provided for M1; CI uses vanilla Postgres 16 + shim                                                                                                                                                                                                                         | When the owner provides a dedicated ZUILT Supabase project                                                                                                                                                     |
| `/api/health` against hosted Supabase (TLS, pooler on port 6543)                                                                                                                                                                                                    | Same                                                                                                                                                                                                                                                                                               | Same                                                                                                                                                                                                           |
| Live Gemini call through `GeminiProvider` (structured output with `CV_RESPONSE_SCHEMA` / `PORTFOLIO_RESPONSE_SCHEMA`; schema accepted by the API; extraction quality on real CVs)                                                                                   | Implemented in M4, but no `GEMINI_API_KEY` was provided; request/response handling is unit-tested with an injected `fetch`, extraction with `TestOnlyStubAiProvider`                                                                                                                               | As soon as a key is provided: set `GEMINI_API_KEY`, upload a real CV, run extract, review results                                                                                                              |
| Live Supabase Auth: sign-up, confirmation email (`/auth/callback`, `/auth/confirm`), sign-in, token refresh in `proxy.ts`, sign-out                                                                                                                                 | No ZUILT Supabase project configured. Covered by a local fake of the Auth HTTP API (gateway test) and an in-memory gateway (route tests); a manual `next start` smoke against a fake Auth server passed                                                                                            | When the owner provides a dedicated ZUILT Supabase project                                                                                                                                                     |
| M2 migration on hosted Supabase: triggers on `auth.users`, `postgres` role can `SET ROLE authenticated`, default Supabase grants revoked as intended                                                                                                                | Same; verified only on Postgres 16 (CI) / 17 (local) with the shim                                                                                                                                                                                                                                 | Same; run `pnpm db:migrate` then the RLS suite pattern with real JWTs                                                                                                                                          |
| M3 migration on the live project (`cjwzzcxmvfhkpirogrsb`): new `private.*` functions, deferred constraint trigger, grants; then the M3 management suite pattern against it                                                                                          | A live Supabase project now exists, but `DATABASE_URL` was not provided, so no migration was run against it. Verified on Postgres 16 (CI) / 17 (local) with the shim                                                                                                                               | When `DATABASE_URL` for the ZUILT project is provided: `pnpm db:migrate` (M1–M4 in order), then smoke                                                                                                          |
| Live end-to-end UI smoke of the M3 shell (switcher, settings, member management) on a deployed build with real Supabase Auth                                                                                                                                        | No deployment target and no live `DATABASE_URL`; verified with `next start` + local Postgres + local fake Auth API (HTTP-level)                                                                                                                                                                    | With the live project and a deployment                                                                                                                                                                         |
| M4 migration on the live project: tables, functions, **`cv-files` bucket + `storage.objects` policies created by the `postgres` role**                                                                                                                              | No `DATABASE_URL`; verified on Postgres 16 (CI) / 17 (local) with the storage shim                                                                                                                                                                                                                 | With `DATABASE_URL`: `pnpm db:migrate`, then check the bucket is private with a 10 MB limit                                                                                                                    |
| Supabase Storage live behaviour: signed upload URL creation with a user JWT applies our INSERT policy; raw-body `PUT` to the signed URL; `/object/authenticated` download; `/object/sign` download URL; bulk delete; CORS for browser `PUT`                         | No live project credentials; the adapter is tested against request shapes and a local fake Storage API that enforces the same policies via SQL (manual `next start` smoke)                                                                                                                         | With the live project: upload a PDF and a DOCX from the browser, download, delete                                                                                                                              |
| Live Firecrawl `/v1/scrape` call and robots.txt fetch from the deployment network                                                                                                                                                                                   | No `FIRECRAWL_API_KEY`; adapter tested with an injected `fetch`, pipeline with a test adapter and a local robots server                                                                                                                                                                            | When a key is provided                                                                                                                                                                                         |
| Browser test of the CV upload UI (file picker, progress, new version, review queue, portfolio panel) at desktop/tablet/mobile widths                                                                                                                                | No headless browser in the sandbox; verified by API-level `next start` smoke and rendered-HTML checks                                                                                                                                                                                              | Playwright in CI (M12 at the latest)                                                                                                                                                                           |
| Browser/visual tests of the app shell at desktop, tablet and mobile widths (drawer, dropdown keyboard behaviour)                                                                                                                                                    | No headless browser available in the build sandbox; layouts use Tailwind breakpoints and were verified by rendered-HTML checks only                                                                                                                                                                | Add Playwright to CI (M12 at the latest)                                                                                                                                                                       |
| M5 migration on the live project (`cjwzzcxmvfhkpirogrsb`): new tables, re-created M4 fact functions (grants kept), trigger, check constraints using `private.valid_label_list`/`valid_host_list`                                                                    | No `DATABASE_URL`; verified on Postgres 17 locally (fresh DB + re-run) and Postgres 16 in CI                                                                                                                                                                                                       | With `DATABASE_URL`: `pnpm db:migrate` (M1–M5 in order)                                                                                                                                                        |
| Signed-in render smoke of `/app/campaigns`, `/app/campaigns/new`, `/app/campaigns/[id]` (forms, CV picker, automation copy, lifecycle) and browser tests at desktop/tablet/mobile widths                                                                            | No headless browser and no live Auth; pages are type-checked and built, every API they call is covered by route tests, and signed-out gating is smoke-tested (CI + local `next start`)                                                                                                             | Playwright in CI (M12 at the latest), or with the live project                                                                                                                                                 |
| Enforcement of the campaign automation permission (approval before external actions, daily cap counted transactionally, destination allow-list, approval/auto-authorisation records)                                                                                | Nothing sends or submits before M9/M10; M5 records the mode and ships the unit-tested decision helper `campaignRequiresApproval`                                                                                                                                                                   | M9 (approvals) / M10 (execution engine) — see architecture §11c                                                                                                                                                |
| Live Gemini agent turn: tool phase (`functionDeclarations`, thought signatures round-trip) and structured output with `AGENT_TURN_SCHEMA` accepted by the API; reply quality; token usage recorded                                                                  | Implemented in M6 behind `AiProvider`, but no `GEMINI_API_KEY`; HTTP shapes unit-tested with an injected `fetch`, the agent with `TestOnlyScriptedAiProvider`                                                                                                                                      | With a key: start a campaign and a workspace conversation, send messages, check replies, suggestions and `ai_usage_events`                                                                                     |
| M6 migration on the live project: new tables, `professional_facts_source_check` replaced, `campaign_context` columns, `on delete set null (conversation_id)` FK (Postgres ≥15), advisory-lock rate limiting                                                         | No `DATABASE_URL`; verified on Postgres 17 locally and Postgres 16 in CI                                                                                                                                                                                                                           | With `DATABASE_URL`: `pnpm db:migrate` (M1–M6 in order)                                                                                                                                                        |
| Signed-in render smoke and browser tests of `/app/agent` and `/app/agent/[id]` (chat, question cards, suggestions, side panel) at desktop/tablet/mobile widths                                                                                                      | No headless browser and no live Auth; pages type-checked and built, every API they call is covered by route tests, signed-out gating smoke-tested                                                                                                                                                  | Playwright in CI (M12 at the latest), or with the live project                                                                                                                                                 |
| Deployed smoke of the worker on Rumpty (`render.yaml`) and the web app on Vercel                                                                                                                                                                                    | Blueprint and docs added in M6; no deployment was made from this work                                                                                                                                                                                                                              | When the owner creates the services and enters the secrets                                                                                                                                                     |
| RLS through PostgREST with a real user JWT (supabase-js data calls)                                                                                                                                                                                                 | App does not use the Data API for these tables; tested via `SET ROLE` + claims, which is the same mechanism                                                                                                                                                                                        | With the live project (one smoke query per table)                                                                                                                                                              |
| Supabase Auth rate limits when sign-in runs server-side (all requests share the server IP)                                                                                                                                                                          | Needs a live project to observe                                                                                                                                                                                                                                                                    | Same; see Known gaps                                                                                                                                                                                           |
| Live Serper search call (`SerperSearchProvider`: request shape, auth header, result parsing, quota/error answers) from the worker network                                                                                                                           | Implemented in M8, but no `SERPER_API_KEY` was provided; the adapter is unit-tested with an injected `fetch`, the pipeline with a test search provider                                                                                                                                             | With a key: run discovery on a real campaign and check the stored listings, source URLs and retrieval times                                                                                                    |
| Live Firecrawl retrieval of real job listing pages during discovery (robots.txt, politeness gap, listing detection and normalisation on real job boards)                                                                                                            | No `FIRECRAWL_API_KEY`; listing-page fetch is tested with a test adapter and local pages; without a key opportunities are stored as `unverified` search results                                                                                                                                    | With a key: run discovery and review which listings are marked `verified`                                                                                                                                      |
| M8 migration on the live project (`cjwzzcxmvfhkpirogrsb`): new tables, job type `opportunity.discovery`, run/job sync trigger, specialists made runnable                                                                                                            | No `DATABASE_URL`; verified on Postgres 17 locally (embedded) and Postgres 16 in CI (applied twice)                                                                                                                                                                                                | With `DATABASE_URL`: `pnpm db:migrate` (M1–M8 in order)                                                                                                                                                        |
| Worker on Rumpty running an `opportunity.discovery` job end to end (lease 300 s, 240 s discovery timeout)                                                                                                                                                           | No deployed worker with a database and keys; covered by DB integration tests with fake providers and a local `--once` / poll smoke of the production bundle                                                                                                                                        | After the migration is applied and keys are set                                                                                                                                                                |
| Signed-in render smoke and browser tests of the campaign Opportunities panel (discover, shortlist, dismiss, filters, research notes)                                                                                                                                | No headless browser and no live Auth; type-checked and built, every API it calls is covered by route tests                                                                                                                                                                                         | Playwright in CI (M12 at the latest), or with the live project                                                                                                                                                 |
| Live sign-in across the split hosting: browser on the Vercel origin → backend on Rumpty with a real Supabase access token (`auth.getUser(token)` verification, token refresh, CORS preflight from the real Vercel origin, `x-zuilt-active-workspace` → cookie sync) | Added with the backend API refactor (2026-12-27); no deployed services or live project. Covered by a local fake Auth API (real supabase-js), an in-memory bearer stand-in, HTTP-level tests and CI smoke (web → API → Postgres)                                                                    | When both services are deployed and `CORS_ALLOWED_ORIGINS` / `NEXT_PUBLIC_API_URL` are set                                                                                                                     |
| Browser test of client-side API calls (bearer token read by `createBrowserClient`, CORS, workspace switch round trip)                                                                                                                                               | No headless browser in the sandbox; the client is unit-tested with an injected `fetch`                                                                                                                                                                                                             | Playwright in CI (M12 at the latest), or with the live project                                                                                                                                                 |
| M9 migration on the live project (`cjwzzcxmvfhkpirogrsb`): new tables, `ai_usage_events` feature/column change, specialists `application`/`communication` runnable                                                                                                  | Not applied to any live database by rule; verified on Postgres 17 locally (fresh DB, applied twice) and Postgres 16 in CI                                                                                                                                                                          | Owner applies `20261230000000_application_intelligence.sql` after M1–M8 (`pnpm db:migrate`)                                                                                                                    |
| Live Gemini application drafts (structured output with the M9 `RESPONSE_SCHEMAS`, draft quality, how often grounding removes statements on real profiles)                                                                                                           | No live key used in this work; generation is tested with `TestOnlyScriptedAiProvider` and the grounding checks with unit fixtures                                                                                                                                                                  | With `GEMINI_API_KEY` on Rumpty: prepare an application, write each draft kind, review removed statements                                                                                                      |
| Signed-in browser tests of `/app/applications` and `/app/applications/[id]` (tabs, edit, approval cards, Autopilot switch) at desktop/tablet/mobile widths                                                                                                          | No headless browser and no live Auth; pages are type-checked, built, server-render tested (`applications.test.ts`) and every API they call is covered by route tests; signed-out gating smoke-tested in CI                                                                                         | Playwright in CI (M12 at the latest), or with the live project                                                                                                                                                 |
| Worker running the Application/Communication specialists end to end on Rumpty with a live AI key                                                                                                                                                                    | Covered by DB integration tests calling the runners with a scripted provider; no deployed worker run                                                                                                                                                                                               | After the migration is applied and the key is set                                                                                                                                                              |
| M10 migration on the live project (`cjwzzcxmvfhkpirogrsb`): integration tables, `approval.execute` job type, heartbeats, dead letters, re-created M9 functions                                                                                                      | Not applied to any live database by rule; verified on Postgres 17 locally (fresh DB, applied twice) and Postgres 16 in CI                                                                                                                                                                          | Owner applies `20261230000000_application_intelligence.sql` then `20261231000000_integrations_durable_execution.sql` (`pnpm db:migrate`) before setting the Gmail variables ([gmail-setup.md](gmail-setup.md)) |
| Live Google tests: real consent screen, code exchange, refresh, revoke and `users.messages.send` with a real Gmail account; `invalid_grant` after the 7-day Testing-mode expiry observed live                                                                       | No Google OAuth client or live keys used in this work; every Google call is tested against the TEST-ONLY `FakeGoogle` behind an injected/stubbed `fetch` (it enforces client credentials, redirect URI, PKCE and single-use codes), including an end-to-end test built only from the four env vars | After the owner sets the four variables on Rumpty: connect a test user, approve an email to yourself, check Sent; disconnect and check Google's third-party access page                                        |
| Browser tests of Settings → Integrations (connect/reconnect/disconnect, callback banners) and the execution/follow-up UI on the application page                                                                                                                    | No headless browser and no live Auth; pages are type-checked, built and server-render tested (`integrations.test.ts`, `applications.test.ts`); every API they call has route tests; signed-out gating smoke-tested in CI                                                                           | Playwright in CI (M12 at the latest), or with the live project                                                                                                                                                 |
| Deployed worker on Rumpty sending a real approved email (heartbeats, restart recovery on a real redeploy)                                                                                                                                                           | No deployed run with Gmail configured; covered by DB integration tests of the job handler and the real queue (`approval-execution.integration.test.ts`)                                                                                                                                            | After the migrations are applied and the variables are set                                                                                                                                                     |
| Agent PA migration on the live project (`20261230100000_agent_assistant.sql`: `agent_memories`, `agent_actions`, conversation summaries, new `private.*` functions)                                                                                                 | Not applied to any live database by rule; verified on Postgres 17 locally (fresh DB, applied twice) and Postgres 16 in CI                                                                                                                                                                          | Owner applies it after M1–M9 (`pnpm db:migrate`)                                                                                                                                                               |
| Live streamed assistant turn (`streamGenerateContent?alt=sse`: deltas, tool calls, thought signatures; Stop aborting the live request; reply quality and grounding removals on real profiles)                                                                       | No live key used; streaming is unit-tested with an injected `fetch`, the engine with `TestOnlyScriptedAiProvider`                                                                                                                                                                                  | With `GEMINI_API_KEY` on Rumpty: chat, confirm an action, press Stop mid-reply                                                                                                                                 |
| SSE through the real hosting path (Vercel browser → Rumpty load balancer: buffering, idle timeouts, disconnect → abort)                                                                                                                                             | No deployed services; covered by `server-stream.test.ts` (real HTTP server) and route tests                                                                                                                                                                                                        | After deploy: stream a long reply and press Stop                                                                                                                                                               |
| Signed-in browser tests of the assistant (briefing chips, live tool activity, confirm cards, memory chips, Settings → Assistant memory)                                                                                                                             | No headless browser and no live Auth; server-render tests and route tests only                                                                                                                                                                                                                     | Playwright in CI (M12 at the latest), or with the live project                                                                                                                                                 |

## Not implemented yet (by milestone)

- **M2 (delivered, see implementation log).** Not in M2 by design: invitation **emails** (M10
  integrations; the inviter shares the link), password reset / change email / OAuth providers,
  workspace context initialisation and the assistant introduction (spec §5 steps 5 and 8 → M6),
  CV upload in onboarding (delivered in M4). `SUPABASE_SERVICE_ROLE_KEY` remains
  optional (unused).
- **M3 (delivered, see implementation log).** Not in M3 by design: workspace avatars/branding and
  other settings that have no consumer yet; per-tab (URL-scoped) active workspace; an audit-log viewer
  (the Activity section arrives with M7); notifying people when they are removed or their role
  changes (email arrives in M10).
- **M4 (delivered, see implementation log).** Not in M4 by design: OCR for scanned/image-only PDFs
  (they report `text_empty`); legacy `.doc`, `.odt`, `.rtf`; crawling more than one page per
  portfolio link; background execution of extraction (runs in the request until the M10 worker);
  a cleanup job for orphaned storage objects (left only when file removal fails after a CV delete;
  they are unreachable and logged); campaign association of CVs and campaign-scoped facts (delivered in M5, see the
  hook in architecture §11b); expiry/review reminders driven by `review_after` (column exists, no
  policy yet); conversational onboarding (M6).
- **M5 (delivered, see implementation log).** Not in M5 by design: opportunity / application /
  execution counters on campaign cards (shown as "not tracked yet" until M7–M9); acting on execution
  settings (`discoveryFrequency` is stored, discovery is M8); **enforcing the automation permission**
  (M9/M10 must call `campaignRequiresApproval`, count external actions per day transactionally,
  re-check the mode inside the execution transaction and store the authorisation with each action);
  delete/archive checks for running executions (M7/M10); pinning a specific CV version to a campaign
  (campaigns use the current version; M9 applications record the version used); agent-written
  campaign context (`source = 'agent'` is allowed by the schema, written from M6); review reminders
  driven by `review_after`; campaign templates/duplication.
- **M6 (delivered, see implementation log).** Not in M6 by design: streaming replies (each turn
  answers in one response); specialist agents, routing and progress reporting (M7); job search,
  matching and application drafting (M8/M9); any external action (`EXTERNAL_ACTIONS_ENABLED = false`;
  the gate is `authorizeToolCall` + `campaignRequiresApproval`); conversational onboarding / the
  assistant introduction after workspace creation (spec §5 steps 5 and 8 — the Agent section is
  reachable from the nav; a guided first conversation can come with M7); editing or deleting single
  messages; sharing a conversation with other members; per-plan limits and credits (M11; the
  `ai_usage_events` ledger is in place).
- **M7 (done):** central orchestrator, specialist registry, routing, Postgres queue and background
  execution of the Context, CV intelligence and Portfolio specialists, failure isolation, Activity.
  Deferred to their milestones: Discovery, Research, Matching (M8), Application, Communication (M9),
  Follow-up (M10) specialist capabilities (recorded as unavailable, never faked); user cancellation of
  a running execution and archive/delete checks for running work (M10); specialist AI calls on the
  usage ledger (when a specialist first needs AI); campaign `lastExecutionAt` (M8).
- **M8 (done):** discovery behind a search adapter (Serper) and the M4 Firecrawl fetcher,
  normalisation, per-campaign dedupe, company research notes, rule-based matching, runnable
  Discovery/Research/Matching specialists, Opportunities panel. Not in M8 by design:
  **AI-assisted matching** (matching is rule-based only — method `rules`, labelled "Rule-based
  estimate"; an AI pass must go through `@zuilt/ai`, be rate limited and recorded in
  `ai_usage_events`); scheduled discovery from `discoveryFrequency` (runs are manual or requested by
  the agent; scheduling comes with M10); AI-written company research (notes are search results with
  their URLs, unverified); more search providers; expiring/closing stale listings; applying (M9).
- **M9 (done, PR #15):** applications per opportunity with the CV version used, grounded AI drafts
  (CV tailoring, cover letter, answers, outreach and follow-up messages), user edits, approvals with
  Autopilot, tracking, Application/Communication specialists. Not in M9 by design: **sending or
  submitting anything** (approvals stay `execution_status = 'not_started'`; M10 executes them and
  must re-check the approval, hashes and Autopilot conditions in the execution transaction); a
  tailored **CV file** (PDF/DOCX) — tailoring is recommendations, a tailored summary, highlights and
  gaps, never an edited CV; reading application questions from the listing automatically (the user
  pastes them); AI-assisted matching (still rule-based); deleting applications (withdraw instead, so
  approvals stay on record); recipient email discovery (addresses are typed by the user).
- **M10 (done):** send-only Gmail per member (OAuth with PKCE, encrypted tokens, reconnect and
  revoke), execution of approved emails on the Postgres queue at most once (re-check at send time,
  retries only for definite non-sends, outcome_unknown never re-sent, dead letters, heartbeats,
  restart recovery), follow-up scheduling, applications sent to an email address. Not in M10 by
  design (owner scope: Gmail only, send-only): **attaching the CV file** to emails (the email body
  only; the CV is not attached); **showing the connected Gmail address** in Settings (send-only scope
  cannot read the profile without an extra scope; the status, scopes and dates are shown); a
  **follow-up specialist runner** (follow-ups are scheduled by members; the agent's Follow-up
  specialist stays unavailable); **scheduled discovery** from `discoveryFrequency` (runs stay manual
  or agent-requested); **cancelling general running jobs** (only emails and follow-ups can be
  cancelled before sending); **requeueing dead letters** (they are recorded, not replayed — no UI or
  function yet); **revoking at Google when a member leaves or is removed** (their connection is
  unusable because sending re-checks membership, but the grant stays at Google until they remove it
  or reconnect elsewhere); Outlook and job-platform submissions; invitation emails.
- **Agent PA (in review):** tool use, memory, confirmable actions with Autopilot, streaming with
  Stop, briefing. Not in it by design: the assistant **sending** anything (it can only request M9
  approvals; M10 executes); proactive messages or scheduled briefings; memory shared between members
  or workspaces; editing a proposal before confirming (cancel and ask again); a cross-instance Stop.
- **M11** Credit ledger, plans, payments.
- **M12** Analytics, monitoring, security review, launch readiness.

## Known gaps

- **Agent PA:** `remember` saves a memory without a confirm card (the member's own stated
  preference; shown as a chip with Forget, and in Settings). Memories reach the prompt as a labelled data block, not as instructions.
- **Agent PA:** the Stop registry (`runningTurns`) lives in the API process. Closing the stream
  cancels on any instance; the explicit `POST …/cancel` only reaches the turn on the same instance.
  Fine for the single Rumpty service; needs sticky routing or a shared store if scaled out.
- **Agent PA:** the M6 `sendAgentMessage` engine is still in `@zuilt/agent` (no route uses it);
  remove it in a follow-up once the assistant has run live.
- **Agent PA:** `containsNumber` is now exported from `@zuilt/applications` grounding so the
  assistant reuses M9's number check.
- **Agent PA:** a turn still runs inside the HTTP request (streamed); a crashed turn leaves a
  `started` usage row that blocks the conversation for at most 2 minutes (`agent_busy`), as in M6.
- **M10 — Google Testing mode:** an External OAuth app in **Testing** gets refresh tokens that expire
  after **7 days** (`gmail.send` is outside the name/email/profile exemption), so members would have
  to reconnect weekly. The app must be **published**; `gmail.send` is a sensitive scope, so Google
  verification is required for a verified production app (unverified: warning screen, 100 users).
  The code handles expiry safely: `invalid_grant` on refresh marks the connection
  `reconnect_required`, the email waits (`waiting_for_connection`) and is sent once after reconnecting
  (tested: `integrations.integration.test.ts` "reconnect…" and `gmail-env-e2e.integration.test.ts`).
- **M10:** changing or losing `ENCRYPTION_KEY` makes stored refresh tokens and pending OAuth states
  unreadable; affected members see "reconnect" (no rotation with two keys yet).
- **M10:** a send whose outcome is unknown (Gmail 5xx, timeout, crash after the send started) is
  never retried; the member checks their Sent folder and can request a new approval.
- **M10:** the API and worker read the Gmail configuration once per process; changing the variables
  needs a redeploy (normal on Rumpty).

- **M9:** grounding is deterministic and conservative: numbers must appear in the cited sources,
  skills anywhere in the user's records, capitalised names in the records or the opening's
  title/company/location. Paraphrased but true statements can be removed (they are listed with the
  reason), and a true-sounding claim that cites a real but unrelated record and uses no number,
  listed skill or name can pass — the user reviews every draft before approving.
- **M9:** application drafts run inside the HTTP request (one AI call, 60 s timeout); the
  specialists run them in the worker. A crashed request leaves a `started` usage row that blocks that
  application's drafts for at most 2 minutes (`application_ai_busy`).
- **M9:** the Autopilot daily cap counts every approval granted for the campaign in the last 24 h
  (by a person or automatically), which can only make Autopilot ask more often, never less.
- **M9:** the Application/Communication specialists write through the member functions as the
  requesting member (same checks, limits and audit as the UI), not through lease-bound worker
  functions.
- **M9:** the "Opportunities" nav item is still a placeholder; opportunities live on each campaign
  page (unchanged in M9).

- **Landing / UI refresh (2026-12-27):** no browser-level visual or Playwright tests (the repo has
  no Playwright/RTL setup; landing and primitives are covered by server-render tests). Dark mode
  not built (light theme only). Early access is messaging only by owner decision: **no waitlist,
  no `early_access_signups` table, no migration** — CTAs go to `/register`. Some inner component
  copy still predates M8 (for example the campaign discovery setting says discovery "arrives in
  milestone M8"); copy changes were out of scope for a visual refresh.

- **M4:** extraction and portfolio fetch endpoints (which will cost AI/Firecrawl credits once keys are
  set) are not rate limited yet; add per-user limits in `createApiRoute` before enabling keys in a
  public deployment (planned with credits, M11, or earlier).
- **M4:** expected "not configured" answers are 503s and are therefore logged at `error` level by the
  generic route logger; they are not incidents.
- **M4:** the grounding filter drops paraphrased descriptions (only text found verbatim survives), so
  extraction is conservative by design; users add or correct the rest.
- **M4:** a suggestion that a document literally contains (e.g. an injected line "Skill: X") passes
  grounding; it is still only an unverified suggestion shown with its evidence quote for review.
- **M4:** Firecrawl fetches pages from its own network: our SSRF policy is enforced on the URL we send,
  on robots.txt (our client) and on the final URL Firecrawl reports, not on Firecrawl's internal hops.

- **M5:** campaign automation set to `limited`/`full` by an owner/admin stays in place if that person
  later loses the role; M9/M10 should decide whether to require re-confirmation (the setter and time
  are recorded and audited).
- **M5:** "any destination" (empty allow-list) in limited mode is permitted by design but still bounded
  by the daily cap and allowed action types; the UI says so.
- **M5:** campaign create/edit/status/automation endpoints are not rate limited (members only; audited).
- **M5:** the target-vs-excluded company overlap check is case-insensitive in the API but
  case-sensitive in the database constraint (the API always runs first).

- **Hosting refactor (2026-12-27):** every signed-in page render makes 1–3 server-to-server API calls
  (Vercel → Rumpty); put both services in nearby regions. The API and the job worker share one process
  and event loop; a CPU-heavy job (PDF parsing) can add latency to requests — split into two services
  if that shows up.
- **Hosting refactor:** the active workspace is synced from the API's `x-zuilt-active-workspace`
  header into the web cookie by a second, same-origin call; if that call fails the switch still
  happened on the server and the next page shows the previous preference until the user switches
  again.

- **M8:** discovery limits (1 open run per campaign, 10 per member per workspace and 30 per workspace
  per 24 h) and pipeline caps (3 queries, 30 results, 8 page fetches per run) are constants; changing
  them needs a new migration or code change.
- **M8:** without `FIRECRAWL_API_KEY` listings come only from search-result snippets and are stored
  as `unverified`; fields the snippet does not state stay empty (never guessed).
- **M8:** match scores count only what a listing states; criteria a listing is silent on are listed
  as unknown and left out of the score, so confidence is at most "medium". Scores are estimates, not
  guarantees.
- **M8:** the worker's `--once` smoke mode exits 1 when the database is unreachable; the long-running
  worker logs `poll failed` and keeps polling.

- **M6:** rate limiting exists only for AI agent turns (in SQL). M4 extraction/portfolio endpoints,
  auth endpoints and other writes are still not rate limited; add limits before public launch.
- **M6:** rate-limit numbers are constants in the migration; changing them needs a new migration.
- **M6:** a turn runs inside the HTTP request (up to ~3 sequential AI calls with a 60 s timeout each);
  long turns move to the worker with M10. A crashed turn leaves a `started` usage row that blocks the
  conversation for at most 2 minutes (`agent_busy`).
- **M6:** clarification questions/answers are visible to all workspace members (the answers are copied
  into shared campaign/profile records); conversations and messages are private.
- **M6:** suggestions whose evidence is paraphrased rather than quoted are dropped (conservative by
  design); the reply payload counts them (`droppedSuggestions`).
- **M6:** an AI-written question in a workspace chat saves its answer as a `career_preference` fact
  prefixed with the question label; there is no richer mapping to other fact categories yet.
- Key-based log redaction is intentionally broad: any key containing `token`, `session`, `secret` etc. is
  redacted, so a harmless field like `tokenCount` is hidden too. Name such fields without those words
  (e.g. `inputUnits`) or narrow the pattern with a test when it matters.
- Deployment configuration: `render.yaml` (worker on Rumpty) and Vercel settings documented in
  architecture §15; migrations stay a manual step.
- `/api/health` is public; it exposes configuration booleans outside production only.
- **M2:** no application-level rate limiting on `/api/auth/*`, invitation creation or invite preview.
  Supabase Auth limits apply, but because sign-in runs server-side they are counted against the
  server's IP; add per-IP/per-account limits in `createApiRoute` (planned M12, earlier if abused).
- **M2:** sign-in/sign-up audit events are not written to `audit_logs` (Supabase keeps its own auth
  audit log); workspace events are.
- **M2:** `audit_logs` is append-only by privileges (no API role can write it) but has no trigger
  blocking updates by privileged roles.
- **M2:** an invitation preview shows the invited email and workspace name to anyone holding the link
  (the link is the secret).
- **M2/M3:** the UI has no visual regression / browser tests; pages were verified by HTTP smoke tests
  and rendered-HTML checks.
- **M3:** the active workspace is one httpOnly cookie per browser: switching in one tab changes what
  other tabs show on their next navigation. Every request re-checks membership, so this is a UX
  limitation, not an isolation gap.
- **M3:** deleting a user **account** that is the last owner of a workspace with other members leaves
  that workspace without an owner (the owner invariant deliberately does not block account deletion).
  The account-deletion flow (M12) must promote the longest-standing admin, or the oldest member, and
  audit it. Until then no product path deletes accounts.
- **M3:** removing a member, changing roles and deleting a workspace are not rate limited (owners and
  admins only; audited).
- **M3:** confirmations for remove/leave/transfer use the browser's native `confirm()` dialog; delete
  uses a typed-name confirmation.

- **M7:** migration `20261228000000_agent_orchestration` and its RLS/queue/worker tests ran on throwaway
  Postgres (local and CI) only. Not run: applying it to the live project `cjwzzcxmvfhkpirogrsb` (owner
  step), the deployed Rumpty worker processing a real job against Supabase (needs the live migration;
  the worker's role must be able to `set role authenticated`), and a live-model turn producing a plan.

## One-flow chat (2026-12-29)

- **Phase 1:** no browser (Playwright) test of the new shell and chat at desktop/tablet/mobile
  widths; guarded by rendered-HTML component tests and API route tests (send → stream → Confirm →
  reload, reload mid-reply, Stop). A live check of first-token time with the real model and of page
  first paint on Vercel/Rumpty is the owner's verification step (see the PR).
- **Phase 1:** the live "Confirm then reload → Something went wrong" error was not reproduced locally;
  the thread can no longer end on the error page (browser fallback + per-message boundaries), and
  the server logs `thread not loaded on the server` with the cause if a read fails.
- **Phase 1:** removed from the UI (data and API kept): rename/delete a chat, clarification cards,
  suggestion review, memory chips (memory is managed in Settings), work-plan progress. (Rename and
  delete came back in phase 3.)
- **Phase 1:** the sign-in token cache means a token revoked on Supabase keeps working on the API for
  up to 60 s.
- **Phase 1:** the recent-chats dot shows "reply being written" only (per API process); the
  campaign running/paused dot arrives with campaign = chat (phase 3, not started).
- **Phase 1:** the keep-warm workflow pings the Rumpty URL every 10 minutes from GitHub Actions;
  disable it if the hosting plan does not sleep or if the minutes matter.
- **Phases 3–5** were deferred on 2026-12-29 and built on 2026-12-30 (see below).
- **Phase 2 (CV in chat):** no browser (Playwright) test of picking or dropping a file; guarded by
  the upload-helper tests, composer render tests, and the `use` route + `useCvVersion` integration
  tests on throwaway Postgres. A live attach with the real model (summary quality, time to the
  reply) and the live storage upload on Vercel/Rumpty is the owner's verification step.
- **Phase 2:** the CV is read inside the `use` request (synchronous, as in M4); a long CV holds the
  request up to the model timeout. Moving it to the worker is not done.
- **Phase 2:** facts from an attached CV are accepted without review. A member who wants one removed
  says so in the chat; there is no profile page to edit facts any more.
- **Phase 2:** only the first file of a multi-file drop is attached; image CVs are not read (no OCR).
- **Phase 3 (campaign = chat):** no browser test of the sidebar ⋯ menu (rename/delete) or the dot;
  covered by unit tests of the dot rule and the existing route tests. A live run of "find me …" with
  the real model and Serper is the owner's verification step.
- **Phase 3:** old campaigns created on the removed Campaigns page are not linked to any chat; they
  keep running only if something requests a run. Old chats without a campaign get one the next time
  the member says what they want in them.
- **Phase 3:** a run's report goes to the chat of the member who asked; teammates' chats are not
  written to. Scheduled (automatic) re-runs are not added; a run happens when the campaign is set up,
  re-targeted, or the member says "search again".
- **Phase 4 (find and email):** no live test with real Serper places, real company sites through
  Firecrawl, the model writing the emails, or a real Gmail send of a find-and-email draft; covered by
  injected fakes (simulated search/places/pages, scripted AI) and the M10 fake Google. The owner's
  verification: say "find me … in Lagos" in a chat with Gmail connected and check Sent mail.
- **Phase 4:** contact emails are taken only from the listing page and a business's home and
  `/contact` pages (up to 8 site fetches per run); other pages (team, about) are not crawled.
- **Phase 4:** a member's reply to an email (including "no thanks") is not read (send-only Gmail);
  the opt-out is honoured by the no-repeat guardrail, never by reading replies.
- **Phase 4:** the daily scheduler runs on the worker's clock (hourly tick, 20-hour gap); no per-member
  time of day.
- **Phase 5 (Autopilot default):** no browser test of the Approve / Edit / Not now cards or the
  settings switch click; covered by render tests and the integration tests of the same routes. The
  owner's check: turn on manual approval, say "find me …", approve one card and check Sent mail.
- **Phase 5:** existing campaigns created before phase 5 keep their stored mode (often Ask first);
  they are not switched to Autopilot automatically.
- **Phase 5:** the assistant's own action Autopilot with manual approval on is enforced in SQL
  (`propose_agent_action`) but has no dedicated integration test.
