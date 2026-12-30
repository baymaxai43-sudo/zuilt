# Implementation log

Newest first. One entry per milestone (or significant change), listing exact files, migrations and tests.

## Current status (resume here)

| Milestone                                  | Status                      | Merged as          |
| ------------------------------------------ | --------------------------- | ------------------ |
| M1 Foundation and architecture             | Done                        | PR #1 (`3590fe0`)  |
| M2 Authentication and workspace creation   | Done                        | PR #2 (`6444ad6`)  |
| M3 Workspace management                    | Done                        | PR #3 (`7e6b4e6`)  |
| M4 Professional identity and CV library    | Done (live checks deferred) | PR #4 (`80993d3`)  |
| M5 Campaign management                     | Done (live checks deferred) | PR #5 (`e39fcf7`)  |
| M6 Central agent and context intelligence  | Done (live checks deferred) | PR #6 (squash)     |
| M7 Agent orchestration                     | Done (live checks deferred) | PR #9 (squash)     |
| M8 Opportunity discovery and research      | Done (live checks deferred) | PR #10 (squash)    |
| Backend API on Rumpty (hosting refactor)   | Done                        | PR #12 (`26d0739`) |
| Landing page and UI refresh                | Done                        | PR #13 (`aa270bd`) |
| Agent chat redesign                        | Done                        | PR #14 (`3f3a674`) |
| M9 Application intelligence and approvals  | Done (live checks deferred) | PR #15 (`1649be7`) |
| M10 Integrations and durable execution     | Done (live checks deferred) | PR #17 (`81f03fb`) |
| Agent as a personal assistant (PA)         | Done                        | PR #16 (`500ec06`) |
| One-flow chat, phase 1 (speed, chat, nav)  | Done                        | PR #19 (`1930b05`) |
| One-flow chat, phase 2 (CV in the chat)    | Done                        | PR #20 (`ab81dda`) |
| One-flow chat, phase 3 (campaign = chat)   | Done                        | PR #21 (`ec5b564`) |
| One-flow chat, phase 4 (find and email)    | Done                        | PR #22 (`f8161b4`) |
| One-flow chat, phase 5 (Autopilot default) | **This PR**                 | —                  |
| One-flow chat, phase 6 (restyle)           | Next                        | —                  |
| M11 Credits, plans and payments            | **Next**                    | —                  |

From M7 on, another coding agent builds each milestone and opens the PR; Hark reviews and merges.
Start with [AGENTS.md](../AGENTS.md), [spec.md](spec.md) §19 and [milestones.md](milestones.md).

**Architecture since 2026-12-27 (owner-approved):** the web app (Vercel, `apps/web`) has **no
database or provider keys**; every data route lives in `packages/api` and is served on Rumpty by
`apps/worker` (one process: HTTP API + job worker). The web app calls it at `NEXT_PUBLIC_API_URL` with
the Supabase access token as `Authorization: Bearer`; CORS is an exact allow-list
(`CORS_ALLOWED_ORIGINS`). **New API routes go in `packages/api/src/routes/*` and `API_ROUTES`
(`packages/api/src/router.ts`), never in `apps/web`**; pages read through `lib/server/backend.ts`,
client components through `lib/client/api.ts` (ESLint blocks value imports of the service packages
and any import of `@zuilt/db` / `@zuilt/ai` / `@zuilt/api` in `apps/web`). Route tests live next to
the routes in `packages/api` (bearer-token `FakeAuth`, `TestBrowser`).

**M9 merged** as PR #15 (`1649be7`). **M10 merged** (Gmail send-only + durable execution) — see
the M10 entry below. Neither migration is applied to the live database yet:
`20261230000000_application_intelligence.sql` and then
`20261231000000_integrations_durable_execution.sql` are applied by the owner (`pnpm db:migrate`,
after M1–M8) **before** the Gmail variables are set on Rumpty. Gmail setup, step by step:
[gmail-setup.md](gmail-setup.md).

**The personal-assistant agent upgrade is in review** (branch `agent-pa`, draft PR #16): tool use
over the member's records, memory, confirmable actions with Autopilot, streamed replies with Stop,
an opening briefing — see its entry below. Its migration `20261230100000_agent_assistant.sql` is
**not applied to any live database**; it sorts before M10's, so on a database that already has M10
`pnpm db:migrate` applies it as a pending earlier version (the runner applies every missing file in
name order). The owner applies it when merging.

**Next step — M11 Credits, plans and payments** (spec §18 M11). Open M10 follow-ups are listed in
[deferred.md](deferred.md) (live Google tests, CV attachment, follow-up specialist runner,
scheduled discovery, cancelling general jobs, requeueing dead letters, revoke on member leave).

**Blocked on the owner (not on code):** `DATABASE_URL` for the live project `cjwzzcxmvfhkpirogrsb`
(then `pnpm db:migrate` applies M1–M8, including the `cv-files` bucket and storage policies; until
M7/M8 are applied the Rumpty worker logs `poll failed` every poll), `NEXT_PUBLIC_SUPABASE_ANON_KEY`,
`GEMINI_API_KEY` (and `GEMINI_MODEL` set in the environment — the code default is retired),
`FIRECRAWL_API_KEY`, `SERPER_API_KEY`, the four Gmail variables (`GOOGLE_CLIENT_ID`,
`GOOGLE_CLIENT_SECRET`, `GOOGLE_OAUTH_REDIRECT_URI`, `ENCRYPTION_KEY`, Rumpty only), and the Vercel (web) / Rumpty (backend) services: Vercel
needs `NEXT_PUBLIC_API_URL`, `APP_URL`, `APP_ENV`, `NEXT_PUBLIC_SUPABASE_URL/ANON_KEY` only; Rumpty
needs `CORS_ALLOWED_ORIGINS` plus the database and provider keys (see README "Deploy"). See
[deferred.md](deferred.md) for every deferred live test.

## 2026-12-30 — One-flow chat, phase 5: Autopilot by default, manual approval switch

**Why (owner, upgrade spec §7):** full Autopilot is the default; manual approval is one switch in
Workspace Settings, and when it is on the email drafts appear in the chat with Approve / Edit.

**What happens now:**

- **New campaigns start on full Autopilot** (database trigger `campaigns_autopilot_default`: a
  campaign inserted with the old default is set to `full`, set by the workspace owner, audited
  `campaign.autopilot_default`). Asking for a mode at creation (including Ask first) replaces it
  (`createCampaign` now always applies an explicit `automation`). Autopilot still only counts while
  its setter is an owner/admin, and all phase 4 guardrails apply.
- **Workspace Settings → Emails → manual approval switch** (owners and admins; audited
  `workspace.manual_approval_changed`). While on, every external action in the workspace asks
  first whatever the campaign's stored mode (`private.approval_decision` → reason
  `workspace_manual_approval`; `approvalDecision`/`campaignRequiresApproval` mirror it through
  `CampaignView.manualApproval`). The assistant's Autopilot for its own actions
  (`propose_agent_action`) also asks; the chat's own search settings still run at once.
- **Existing campaigns keep their stored mode.** The switch overrides them while it is on; turning
  it off returns each campaign to its stored mode. Because M10 re-checks the decision at send time,
  turning manual approval on also holds Autopilot emails that are queued but not yet sent (they go
  back to a person).
- **In the chat**, with manual approval on, the search report lists each email as a card: draft
  (subject + body), **Approve** (M9 decision → M10 sends once), **Edit** (saves a new draft version,
  which supersedes the old approval, asks again for the edited text and approves it), **Not now**
  (cancels the approval; the company can be emailed later).

**Database — `20270103000000_autopilot_default.sql`:** `workspaces.manual_approval` (+ set by/at),
`private.set_workspace_manual_approval`, trigger `campaigns_autopilot_default`
(`private.campaign_autopilot_default`), `private.approval_decision` and
`private.propose_agent_action` re-created (one added check each).

**Changed:** `packages/campaigns/src/{model,service}.ts`, `packages/agent/src/assistant/outreach.ts`
(settings: `manualApproval`, `canEditManualApproval`; report copy), web `email-draft-card.tsx`
(new), `outreach-settings.tsx` (switch), `agent.tsx` (cards under reports), `landing.tsx` (copy:
Autopilot default), CI smoke (latest migration). Older suites that test Ask first disable the
default trigger for their own throwaway database.

**Tests:** Autopilot default on create (and Ask first on request, audited), manual switch
(owner/admin only, audited, reason recorded on approvals, Approve path, off again), pure
`approvalDecision` override, settings route (member 403, owner toggles), web switch + draft card
helpers (8).

## 2026-12-30 — One-flow chat, phase 4: find and email

**Why (owner, agreed upgrade spec §6–§7):** a chat's search should not stop at a list. ZUILT finds
jobs, gigs and local businesses, keeps the public contact email each company shows, writes a
tailored email per target and sends it from the member's Gmail, inside fixed guardrails, then says
what it did in the chat ("Sent 8 emails today: 5 roles and 3 local businesses").

**What happens now:**

- **Find targets.** A chat campaign's search (worker `findTargets: true`) also runs one gig query
  (`buildGigQuery`) and, when a location is known, a Serper **places** search
  (`SerperSearchProvider.places`, `POST /places`) for local businesses in a sector that fits the role
  (`placesQuery`). Each listing is tagged `job` or `gig` (`listingKind`); a business with a website is
  an "open application" target (`normalizeBusiness`). Location rule: the chat's location wins, else
  the CV city (`cvLocation`), none for remote-only.
- **Contact emails only from opened pages.** `extractEmails` + `pickContactEmail` read the listing
  page ZUILT opened, or a business's own site and its `/contact` page (guarded fetcher / Firecrawl).
  Same-site mailboxes only (careers/jobs/hr first, then hello/info); no-reply, example and file-name
  addresses are dropped. Nothing is guessed.
- **Email per target.** After the search, `afterCampaignSearch` → `runCampaignOutreach`: best fit
  first (jobs and gigs by match score, then businesses), skip anything already contacted, start the
  application, write a grounded M9 outreach draft (company page text as the description), then
  request a `send_email` approval (M9). On an Autopilot campaign the database approves it and the
  M10 queue sends it once; otherwise it waits for approval.
- **Without Gmail:** drafts only (up to 10 per run) and the report asks the member to connect Gmail.
  Missing AI/search keys are reported plainly ("isn't set up on this ZUILT server").
- **Guardrails (database trigger, whatever asks):** at most the workspace's daily limit (default 20) email applications per 24 h, one email per company (name or company email domain), never the
  same address twice; follow-ups exempt from the last two. The sender appends an opt-out line
  (`OPT_OUT_LINE`) outside the approved text. Every run is audited (`campaign.outreach_run`).
- **One report in the chat** combining the search and the emails; the assistant tool
  `get_outreach_status` answers "what did you send today?" with `sentTodayLine`.
- **Settings → Emails:** the guardrails, and the daily limit (owners change it, 1–100; others read
  it). `GET`/`PATCH …/outreach-settings`.
- **Daily searches:** the worker calls `private.request_due_campaign_runs` every hour; each active
  chat campaign that has not run for 20 hours gets a run (within the M8 limits), as the chat's owner.

**Database — `20270102000000_find_and_email.sql`:** `opportunities.target_kind`, `contact_email`,
`contact_source_url` (`record_discovered_opportunity` re-created); `workspaces.daily_email_cap`
(+ set by/at) and `private.set_workspace_email_cap` (owner, audited `workspace.email_cap_changed`);
trigger `approvals_email_guardrails` (`private.enforce_email_guardrails`; reasons ZA409
`recipient_already_contacted`, `company_already_contacted`, ZA429 `daily_email_cap_reached`);
`private.record_outreach_run`; `private.request_due_campaign_runs` (service role only).

**Changed:** `packages/opportunities/src/{contacts (new), search, pipeline, worker, normalize,
service, testing}.ts`, `packages/agent/src/assistant/{outreach (new), chat-campaign, tools, prompt,
index}.ts`, `packages/integrations/src/compose.ts` (opt-out line), `packages/applications/src/errors.ts`,
`packages/api` (`outreach-settings` routes), `apps/worker/src/main.ts` (after-search hook, hourly
scheduler), web `outreach-settings.tsx` (new) and Settings page, CI smoke (latest migration).

**Tests:** new `outreach.integration.test.ts` (9: limit setting owner-only/validated/audited;
guardrails — repeat address, same company by name and by email domain, daily limit; run without
Gmail drafts + asks to connect and never re-drafts; Autopilot queues 1 role/1 gig/1 business and
skips a second email to the same company; Ask first waits and the limit stops the next run; Gmail
not configured counts as not connected; paused does nothing; after-search report in the chat;
daily scheduler; grants), `outreach.test.ts` (5 pure), 7 new opportunities tests (emails,
mailbox choice, gig/business kinds and queries, location rule, Serper places adapter, discovery with
targets), API route test for outreach settings, web form test (3). M10/worker/e2e suites updated
for the guardrails (distinct companies and domains) and the opt-out line.

**Owner:** migration applied live by Hark (owner pre-approved), PR #22 → `f8161b4`. Live checks
with real Serper places, a real Gmail send and the model are in [deferred.md](deferred.md).

## 2026-12-30 — One-flow chat, phase 3: campaign = chat

**Why (owner, agreed upgrade spec §4):** there is no Campaigns page. The member says what they want
in a chat ("find me remote React jobs"); the assistant creates that chat's campaign behind the
scenes, runs it, reports and takes tweaks in the same thread. A new search is a new chat.

**What happens now:**

- A chat holds at most one campaign. `create_campaign` (chat without a search) runs at once — no
  confirm card — creates the campaign (a taken name gets " (2)"), links it to the chat
  (`private.link_agent_conversation_campaign`), attaches the member's newest ready CV and starts a
  search run (M8 discovery). Location rule enforced: the chat's location wins, else the CV's city
  (contact location → preferred location → current job), remote-only needs none; with neither the
  run waits and the assistant asks once.
- In a chat with a search: `update_campaign` (tweaks; a changed target/location searches again),
  `run_campaign` (search now) and `set_campaign_status` (pause/resume) run at once on that chat's
  campaign. These four are the "chat-campaign" tools: recorded in `agent_actions` with
  authorisation `autopilot` and audited as `agent.action_chat_campaign`. Every other action is
  unchanged (Ask first unless the campaign's Autopilot covers it).
- When a search run finishes, the worker posts a short report into the campaign's chat ("Found 3 new
  openings. Best matches: …"), as the member who asked, via `reportToCampaignChat`.
- Sidebar: each chat shows a dot — green while its search runs (campaign active) or a reply is being
  written, grey when paused. A ⋯ menu renames or deletes a chat; deleting a chat pauses its search
  (the campaign and its history are kept).
- Campaign-less actions (forget a memory) now work in campaign chats; a second campaign in one chat
  is refused (`conversation_has_campaign`).

**Database — `20270101000000_chat_campaigns.sql`:** `private.link_agent_conversation_campaign`
(owner of the chat; same workspace; not archived; one chat per campaign; audited
`agent_conversation.campaign_linked`), `private.agent_action_chat_campaign`, and
`private.propose_agent_action` re-created (chat-campaign authorisation; boundary change above). New
reasons: ZA409 `conversation_has_campaign`, `campaign_already_linked`. No new tables.

**Changed:** `packages/agent/src/assistant/{chat-campaign (new), tools, actions, engine, prompt,
index}.ts`, `packages/agent/src/{service,errors}.ts`, `packages/opportunities/src/worker.ts`
(`onFinished` hook), `apps/worker/src/main.ts` (report in chat), web `recent-chats.tsx` (dot, menu,
rename, delete), `app-shell.tsx`, `ui.tsx` (icons), CI smoke (latest migration).

**Tests:** chat campaign create/link/run/audit, numbered names, one campaign per chat, link refusals
(owner only, once, one chat per campaign), tweaks/search now/pause/resume, report into the chat (and
not into another member's), delete pauses the search, ask-first flow (now on forget-memory),
updated route test (stream → chat campaign + a proposal → confirm → reload), unit tests for the
location rule, CV location, run/report copy and the sidebar dot. Totals in the PR.

**Migrations:** `20270101000000_chat_campaigns.sql`. **Env:** none.

## 2026-12-29 — One-flow chat, phase 1: speed, messages-only chat, navigation

**Why (owner, 2026-12-29):** first words took ~50–80 s, the chat was crowded with cards, six pages
duplicated what the chat does, and reloading a thread after Confirm ended on "Something went wrong".
Goal: a straight, plain, chat-first product. Spec: the agreed upgrade spec (speed, messages-only chat,
navigation, recent chats). Phases 3–5 were deferred by the owner.

**What made first words slow (and the fixes):**

1. Model thinking at the model's default on every round (up to 3 rounds + a final one) →
   `thinking: 'low'` on chat calls (`packages/ai`: `thinkingConfigFor`, 400 → retry without).
2. A long-thread summary model call _before_ the reply → now written after the reply.
3. Sequential opening reads (thread, then records/memory/briefing) → in parallel with the message
   insert; briefing only on a new chat; memory capped at 40; WORK PLAN block dropped from the prompt.
4. Nothing on screen until text → a `status` event right after `start`.
5. Every API call re-verified the token with Supabase Auth → 60 s verified-token cache.
   Per-phase timings are logged (`timingsMs`).

**Changed:** `packages/ai/src/index.ts` (+`thinking.test.ts`), `packages/agent/src/assistant/{engine,
prompt}.ts`, `packages/agent/src/{schemas,service,assessment,specialist-runners}.ts` (copy no longer
points at removed pages), `packages/api/src/auth.ts` (+tests), `packages/api/src/routes/
agent-routes.ts`, web shell/chat/pages (`app-shell.tsx`, new `recent-chats.tsx`, rewritten
`agent.tsx`/`agent-assistant.tsx`, `app/app/agent/**`, `app/app/billing`, `app/app/page.tsx`
redirect, settings tabs, `lib/navigation.ts`, `next.config.ts` redirects, `lib/server/backend.ts`
timeout, `client-config.tsx` warm-up), `.github/workflows/keep-warm.yml`.

**Removed (UI only; tables, services and API routes kept):** pages Overview, CV Library, Profile,
Campaigns (list/new/detail), Opportunities placeholder, Applications (list/detail), Activity, the
`[section]` placeholder (Integrations/Billing "Soon"); components `activity.tsx`,
`applications.tsx` (+test), `campaigns.tsx`, `campaign-card.tsx`, `opportunities.tsx`,
`profile-editor.tsx`. In the chat: work plan, "See all activity", checks/Details dialog,
clarification and suggestion cards, memory chips, tool chips, references, removed-claims notes.

**Confirm → reload crash:** not reproducible locally (route + render tests with the exact post-confirm
data pass); hardened so a thread can't end on the error page — see architecture §16.

**Tests:** new/updated: thinking settings (3), token cache (2), stream `status` event, Confirm →
reload (also after the background step runs), recent-chats `running`, reload mid-reply + Stop (made
race-free), long-thread summary after the reply, web chat render tests (messages only, confirm card,
running thread, server-read fallback, 404, streamed-event folding), navigation + redirects.
Totals in the PR.

**Migrations:** none. **Env:** none.

## 2026-12-29 — Agent as a personal assistant (PA)

**Objective (owner request, 2026-12-28):** make the central assistant behave like a capable
personal assistant: read the member's profile, CVs, campaigns, opportunities, applications and
approvals through tools; remember what the member asks it to; act through tools (campaigns,
applications, drafts, follow-ups) behind confirmation, or on Autopilot campaigns without asking
(still audited); stream replies with a working Stop; ask one clarifying question when unsure; stay
grounded and concise; open with a briefing of what needs the member.

**Owner decisions applied:** the assistant asks before every change by default ("Ask first" →
confirm cards in chat); **Autopilot** (campaign `limited`/`full`, set by an owner/admin who still
holds the role, campaign active) authorises eligible actions immediately and records them in the
audit log. Sending anything outside ZUILT is never an agent action: it is an M9 approval request,
with M9's own rules; M10 executes approvals.

**Database — `20261230100000_agent_assistant.sql`** (not applied live): `agent_memories` (per
member per workspace; kind `preference|fact|goal|constraint`, body ≤500, chat memories carry the
member's own words as `evidence`, unique per lower(body), 200 per member/workspace) and
`agent_actions` (tool, args ≤16 KB, summary, campaign/application, status
`proposed|confirmed|succeeded|failed|cancelled|expired`, authorisation `user_confirmed|autopilot`,
automation mode, outcome/link/error; 24 h expiry; limits 20 proposals/member/hour, 100/workspace/day,
10 open per conversation). `agent_conversations` gains `summary`, `summary_through_seq`. RLS on both
tables: the owning member `SELECT`s their own rows only; no direct writes. Functions
(`private.*`, `SECURITY DEFINER`, empty `search_path`, audited, granted to `authenticated` only):
`add_agent_memory`, `delete_agent_memory`, `clear_agent_memories`,
`agent_action_autopilot_eligible` (only `start_application`, `draft_document`,
`update_application`, `propose_follow_up`, `request_send_approval`; campaign create/edit and memory
deletion always ask), `propose_agent_action` (scope check against the conversation, limits,
Autopilot decision), `lock_agent_action`, `confirm_agent_action`, `cancel_agent_action`,
`finish_agent_action`, `set_agent_conversation_summary`. New reasons: `memory_not_found`,
`action_not_found` (404), `action_closed`, `action_expired` (409), `invalid_memory`,
`invalid_action`, `invalid_summary` (422 → `VALIDATION_ERROR`), `action_rate_limited` (429).

**Agent (`packages/agent/src/assistant/`):** `engine.ts` (`runAssistantTurn`: M6 rate limit via
`begin_ai_call` → store message → context (scope-bounded records, memory, briefing, rule checks,
summary of older messages once 12 sit outside the recent window) → streamed tool loop (≤5 rounds,
≤4 calls/round, ≤12 reads, ≤3 actions, ≤5 memories per turn) → grounding of the reply
(`reply.ts`, claims about the member that no record supports are removed and listed) → store reply,
queue M7 specialists, record usage), `tools.ts` (read tools `get_briefing`, `get_profile`,
`list_cvs`, `list_campaigns`, `get_campaign`, `list_opportunities`, `list_applications`,
`get_application`, `list_approvals`, `list_memories`; action tools `create_campaign`,
`update_campaign`, `start_application`, `draft_document`, `request_send_approval`,
`propose_follow_up` (writes the follow-up message, then schedules it with M10's
`scheduleFollowUp`: a `follow_ups` row backed by a `send_followup` approval), `cancel_follow_up`
(M10 `cancelFollowUp`; always asks), `update_application`, `forget_memory`; `remember`;
`request_send_approval` refuses `send_followup` and points to `propose_follow_up`), `actions.ts` (propose /
confirm / cancel / execute with the DB authorising), `memory.ts`, `briefing.ts` (pending approvals,
follow-ups due, approved-not-sent, drafts to finish, campaigns, next-step chips), `prompt.ts`,
`turns.ts` (per-process Stop registry), `extras.ts`. Destinations for sends/follow-ups must be typed by
the member in the conversation (`requireUserDestination`). Campaign chats can only touch their own
campaign (refused as `outside_context` in code and again in SQL).

**AI (`@zuilt/ai`):** optional `AiProvider.stream()`; `GeminiProvider.stream()` uses
`streamGenerateContent?alt=sse` (text deltas + tool calls), `generateStreaming()` falls back to one
`generate()`; both honour an `AbortSignal` (`ai_cancelled`). `TestOnlyScriptedAiProvider` streams.

**API:** 9 routes (88 total): `POST …/conversations/:id/messages/stream` (SSE: `start`, `delta`,
`tool`, `action`, `memory`, `done`, `error`; errors before the stream are the JSON envelope),
`POST …/conversations/:id/cancel`, `GET …/agent/briefing`, `GET | POST | DELETE …/agent/memories`,
`DELETE …/agent/memories/:memoryId`, `POST …/agent/actions/:actionId/confirm | cancel`. The
existing `POST …/messages` now runs the same assistant turn in one response (fallback).
`createStreamRoute` (handler.ts) and SSE piping with disconnect → abort (server.ts).
`ConversationDetail` gains `actions`, `memories`, `running`.

**Frontend:** `/app/agent` opens with the briefing (workspace scope only) and hands the first
message to the thread page, which streams it; live tool activity, confirm cards (Confirm / Not now,
"Done on Autopilot" labelled), memory chips with Forget, grounding note, Stop (server cancel + abort);
Settings → **Assistant memory** (add, forget, clear all). Files: `components/agent.tsx`,
`agent-assistant.tsx`, `assistant-memory.tsx`, `app/app/agent/page.tsx`,
`app/app/settings/page.tsx`, `lib/client/api.ts` (`SseParser`, `createStreamClient`, `streamApi`).

**Tests:** 677 total with M10 merged in (621 before the merge; M9: 554). New: `packages/agent/src/assistant/assistant.test.ts` (unit),
`assistant.integration.test.ts` (DB: memory, actions, Autopilot, scope isolation, RLS/grants,
summaries, Stop), `packages/ai/src/stream.test.ts`, `packages/api/src/server-stream.test.ts`,
`packages/api/src/routes/assistant-routes.integration.test.ts`,
`apps/web/src/components/agent-assistant.test.ts` (`applyStreamEvent`, `actionStatus`),
`apps/web/src/lib/client/stream.test.ts` (`SseParser`, `createStreamClient`); updated
`agent.test.ts` (new detail shape, briefing, cards, memory, grounding note, running),
`agent-routes.integration.test.ts`, `router.test.ts`. Ran on throwaway Postgres 17 (local) and
Postgres 16 (CI); migrations applied on a fresh DB and re-run, and also with M10 applied first
and this migration after it (out-of-order apply works: no shared objects). CI smoke: health
reports M10's `20261231000000` (the latest), briefing/memories `CONFIG_ERROR`, cross-site writes
to the new routes `403`.

**Known limitations:** `remember` saves a memory without a confirm card (it is the member's own
stated preference, shown as a chip with Forget); the Stop registry is per process (connection
close cancels everywhere; the explicit cancel route needs one instance or sticky routing); the old
M6 `sendAgentMessage` engine is still in the package (unused by routes); `containsNumber` is now
exported from `@zuilt/applications` grounding for reuse; no live AI run (no key used).

## 2026-12-29 — M10: Integrations and durable execution (Gmail send-only)

**Objective (spec §12, §13, §18 M10):** carry out approved external actions safely and durably.
**Owner scope (2026-12-28):** Gmail only, send-only (`gmail.send`); no Google sign-in, no inbox
reading; tokens encrypted at rest; an email is never sent twice.

**Database — `20261231000000_integrations_durable_execution.sql`** (RLS on every table; API roles
`SELECT` at most; writes through `private.*` SECURITY DEFINER functions; audited). **Not applied to
any live database.** Tables: `integration_connections`, `integration_credentials` (encrypted refresh
token, no API-role access), `integration_oauth_states` (state hash + encrypted PKCE verifier, 10 min,
single use, no API-role access), `approval_executions` (one per approval = idempotency key),
`follow_ups`, `background_job_dead_letters` (no API-role access). Queue: job type
`approval.execute`, `heartbeat_at`, `heartbeat_background_job`, `recover_background_jobs`, dead-letter
trigger. `approvals.execution_status` gains `in_progress`; a deferred trigger queues/cancels the
execution as approvals change. Re-created M9 functions: `request_application_approval` (email
destination for `submit_application`, emails/follow-ups after applying), `begin_application_ai_call`
and `save_application_document` (outreach/follow-up drafts after applying). Member functions:
`begin_integration_oauth` (10 starts/hour), `disconnect_integration`, `schedule_follow_up`,
`cancel_follow_up`; backend-only: `consume_integration_oauth_state`, `save_integration_connection`,
`integration_credential_for`, `begin_approval_execution`, `finish_approval_execution`.

**Backend — new package `@zuilt/integrations`:** Google OAuth (PKCE S256, `gmail.send` only,
refresh, revoke), Gmail sender with at-most-once outcome classification, MIME builder, composer
(exactly the approved text), `TokenCipher` (AES-256-GCM bound to member/workspace/purpose),
connections, the `approval.execute` job handler, `gmailRuntimeFromEnv`, TEST-ONLY `FakeGoogle`.
`begin_approval_execution` re-checks everything under locks and commits `sending` before Gmail is
called; only definite non-sends are retried; unknown outcomes are never re-sent; restart recovery
on worker start; heartbeats extend long leases. `invalid_grant` on refresh (revoked, or the 7-day
expiry of Testing-mode apps) marks the connection `reconnect_required` and the email waits until the
member reconnects, then sends once. Worker registers the handler; `@zuilt/applications` shows
executions, follow-ups and `capabilities.emailSending`.

**Configuration:** `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_OAUTH_REDIRECT_URI`,
`ENCRYPTION_KEY` (backend only, names in `.env.example` and `render.yaml`). `gmailConfiguration()`
validates them together (key = 32 bytes base64; redirect https in production and ending with
`/api/integrations/gmail/callback`); partial or malformed = "not configured", never a crash.
`gmailStartupReport()` logs one line at start naming missing/malformed variables (never values) and
warns if `APP_URL` is the backend or localhost. `/health` reports
`integrations.gmail.configured` in every environment (boolean only). `CURRENT_MILESTONE = 'M10'`.
`pnpm check:secrets` also catches Google client secrets, refresh and access tokens.

**API (6 routes, `integration-routes.ts`):** `GET /api/integrations/gmail/callback` (no bearer;
303 to `APP_URL/app/settings/integrations?gmail=…`), `GET /api/workspaces/:ws/integrations`,
`POST …/integrations/gmail/connect`, `POST …/integrations/gmail/disconnect`,
`POST …/applications/:id/follow-ups`, `POST …/follow-ups/:id/cancel`.

**Web:** Settings → Integrations (`/app/settings/integrations`: status, connect / reconnect /
disconnect, callback banners, honest "not configured"), a link from Settings, execution status and
follow-ups on the application page.

**Docs:** [gmail-setup.md](gmail-setup.md) (migrations first, Google Cloud Console steps, redirect
URI `https://zuilt-40daed.rumptycloud.app/api/integrations/gmail/callback`, `ENCRYPTION_KEY`, Rumpty
variables, `APP_URL` = web app URL, 7-day Testing tokens and verification), architecture §3/§7.8/§8/
§11h/§13/§14/§15, API, README Deploy, deferred.

**Tests:** 610 total locally (15 packages, all passing, Postgres 17 throwaway server; M9 was 554). New: `@zuilt/integrations` (unit: OAuth, PKCE, refresh/
invalid_grant, send classification, MIME, composer, cipher; DB: grants/RLS, connect/callback,
ask-first and Autopilot sends, re-check at send time, waiting for connection, retries + dead
letters, unknown outcomes, restart recovery, lease loss, reconnect after `invalid_grant`,
follow-ups, emailed applications, not configured); API routes (auth on every M10 route, callback
redirects, isolation, origins, disconnect/revoke, follow-ups); **end-to-end from env vars only**
(`gmail-env-e2e.integration.test.ts`: real env-driven services and router + FakeGoogle via the
global fetch: `/health` configured → connect → consent → callback → approve → worker sends once →
Google expires the token (`invalid_grant`) → email waits, reconnect, sent once); worker on the real
queue (send once, crash mid-send recovered without re-sending, heartbeats); config (validation,
startup report); health (gmail boolean in production, no values); web (integrations render). CI
smoke: migration `20261231000000`, `integrations.gmail.configured:false`, callback redirect,
M10 foreign-origin writes, `/app/settings/integrations` gated.

## 2026-12-28 — M9: Application intelligence and approvals

**Objective (spec §9 "Application preparation", §10, §11, §18 M9):** CV tailoring, cover letters,
application drafting, communication drafting, an approval interface and application tracking —
with applications in the right campaign context, every generated claim grounded in the user's own
information, external actions behind authorisation, and auditable approvals and rejections.

**Owner decisions applied:** ask before every external action by default; **Autopilot** = the
existing `limited` / `full` automation modes (owner/admin only to turn on, anyone can switch back):
approvals are granted automatically without prompting and still fully written to the audit log; the
UI labels the modes "Ask first", "Autopilot within limits" and "Autopilot" and shows a banner with
"Switch to ask first" on campaigns and applications. Nothing is sent externally in M9: approval
records intent only; execution is M10.

**Database — `20261230000000_application_intelligence.sql`** (RLS on every table, members `SELECT`
only, all writes through `private.*` SECURITY DEFINER functions with empty `search_path`, audited):

- `applications` — one per opportunity (`unique (opportunity_id)`), composite FKs to campaign and
  opportunity in the same workspace, the CV **and CV version** used plus a readable label, tracking
  `stage` (draft → pending_approval → approved → applied → interviewing → offer → hired /
  not_selected / withdrawn), `applied_at` / `applied_via` (`manual` now, `zuilt` reserved), notes.
- `application_documents` — immutable versions per kind (`cv_tailoring`, `cover_letter`, `answers`,
  `outreach_message`, `follow_up_message`): structured content, plain-text body, `content_sha256`
  computed **in SQL** from the body, `generated_by` ai/user, provider/model, `usage_id`, grounding
  report and status (`grounded` / `needs_review` / `user_edited`).
- `approvals` — action type, destination (+ host), covered document ids, payload summary,
  `payload_sha256` (action + destination + CV version + document hashes), status (pending /
  approved / rejected / superseded / cancelled), `authorization_kind` (user_approval /
  automation_limited / automation_full), automation mode snapshot, decision reason, requested
  by/at, decided by/at/note, execution status/result/at (always `not_started` in M9). Partial
  unique index: **one open approval per application and action** (no duplicate submissions).
- `application_events` — member-visible timeline; every event also goes to `audit_logs`.
- `ai_usage_events` gains feature `application_document` and `application_id`.
- Functions (authenticated): `create_application`, `set_application_cv`,
  `begin_application_ai_call` (limits: 5/min and 40/day per member per workspace, 200/day per
  workspace, one draft in progress per application), `save_application_document`,
  `request_application_approval`, `decide_approval`, `cancel_approval`, `set_application_stage`,
  `update_application_notes`. Internal: `lock_application`, `add_application_event`,
  `destination_host`, `approval_decision` (mirrors `approvalDecision()` — parity tested),
  `close_open_approvals`, `application_cv_snapshot`. `agent_specialist_runnable` now includes
  `application` and `communication`.
- Rules in SQL: approvals cover exact content — saving a new version of a covered draft, or
  changing the CV, **supersedes** open approvals and returns the application to draft; approving
  re-checks that the covered drafts are still the latest; members may decide only approvals they
  requested (owners/admins any); Autopilot authorises only if the campaign is active, the person who
  enabled it is **still** owner/admin (else `automation_setter_not_authorized` → a person must
  approve), and for limited mode the action/destination are allowed and the **daily cap** (approved
  actions for the campaign in the last 24 h, counted under the campaign lock) is not reached;
  marking an application applied or withdrawn cancels open approvals.

**Backend — new package `@zuilt/applications`:**

- `grounding.ts` — sources = verified/user-provided profile facts, this campaign's facts,
  user-written campaign context and reuse-authorised confirmed portfolio projects (never unverified
  suggestions, never another campaign), each with a reference `S1…`; facts from the application's
  CV version first. Deterministic checks remove statements that cite unknown references, contain
  numbers the cited sources do not state, name skills the user's records never mention (listing
  requirements included), name organisations/products/places not in the user's records or the
  opening's title/company/location, or make uncited first-person experience claims; summaries and
  answers are strict (every statement must cite). Removed statements are kept in the report with
  their reasons. User edits are kept verbatim with warnings.
- `generation.ts` — prompts (system rules; listing and user note fenced as untrusted data),
  structured-output schemas per kind, validation, assembly; greetings, subjects, sign-offs and the
  signature (the user's own name fact) are written by ZUILT, never the model; CV gaps computed
  deterministically from the listing and the M8 match.
- `service.ts` — list/get/create, AI drafts via `@zuilt/ai` (usage ledger, typed failures, nothing
  saved on failure, `profile_incomplete` when nothing usable exists, `ai_not_configured` 503), user
  edits, approvals, tracking. Approval preview uses `approvalDecision`; the database decides.
- Agent: **Application** specialist (prepares up to 2 shortlisted openings: application + CV
  tailoring + cover letter) and **Communication** specialist (outreach drafts for up to 2
  applications, reports pending approvals) are runnable; neither requests or grants approvals. The
  worker passes the configured AI provider.
- Campaign cards: `applicationsPrepared` counts real applications.
- `destinationHost()` (M5) no longer treats a URL with user info (`https://user@host/x`) as an email
  address (safety fix; SQL mirrors it).

**API (12 routes, `application-routes.ts`):** `GET /applications`, `GET /approvals`,
`POST /campaigns/:campaignId/applications`, `GET|PATCH /applications/:id`, `PUT …/cv`,
`POST …/documents/generate`, `POST …/documents`, `POST …/approvals`, `POST …/stage`,
`POST /approvals/:id/decision`, `POST /approvals/:id/cancel` (all under `/api/workspaces/:ws`).

**Web:** `/app/applications` (pending approvals + applications with stage tabs) and
`/app/applications/[id]` (Autopilot banner, CV picker, drafts per kind with references, grounding
report and removed statements, write with AI / edit, approval request with preview, approval cards
with approve/reject/cancel, tracking and notes, history); "Prepare application" / "Open
application" on opportunity cards; Autopilot banner on the campaign page; pending-approvals notice on
Overview; Applications enabled in the nav. Built with the PR #13/#14 design system.

**Tests:** 554 total locally (Postgres 17): `@zuilt/applications` 45 (34 unit — grounding,
assembly of every kind, prompt fencing, schemas, errors; 11 DB — grants/RLS/isolation, CV version,
AI drafts + ledger + failures, rate limits, approval flow incl. supersede/duplicates/permissions,
Autopilot full/limited/daily cap/setter demoted, tracking, SQL↔TS decision and host parity), API
routes +3 cases (auth on all 12 routes, origin checks, isolation, not-configured 503,
approvals, Autopilot), agent +2 (specialists), web +4 (application workspace render, Autopilot,
nav). CI smoke updated (migration `20261230000000`, M9 foreign-origin writes, new pages gated).

## 2026-12-27 — Agent chat redesign (owner request, not a milestone)

**Owner request:** make the agent interface feel like a modern AI chat app and remove the
conversations list, so the agent page is only the chat.

**Delivered (web only; no API, migration, env or table changes)**

- `/app/agent` is now just a full-height chat (`AgentHome`): no "New conversation" card and no
  "Your conversations" list. A welcoming empty state with four suggested prompts (campaign-specific
  prompts when a campaign is chosen), a compact "About" scope picker above the composer (profile or a
  current campaign; `?campaign=` still pre-selects it). The first message calls the existing
  `POST …/agent/conversations` then `POST …/conversations/:id/messages`, then opens the thread; a
  conversation created by a first message that then fails is reused on retry.
- `/app/agent/[conversationId]` still loads any thread (links from Activity keep working). Header with
  title and scope, a **Details** button (badge = checks needing attention) opening a dialog with "What
  ZUILT checked", rename and delete (moved out of the old sidebar), and a **New chat** button (same
  campaign when the thread has one).
- Chat UI (`components/agent.tsx`): centred column, user bubbles right, assistant replies with the
  ZUILT mark, clarification and suggestion cards inline, typing indicator while waiting, auto-scroll
  that respects a reader who scrolled up plus a "jump to latest" button, sticky composer with
  auto-growing textarea, Enter to send / Shift+Enter new line (IME-safe), send ↔ stop button, character
  count near the limit, `role="log"` live region, mobile layout. The API reply is not streamed, so
  **Stop** stops waiting (the reply, if the server finishes it, appears on the next update); it does
  not cancel the request server-side.
- `components/chat-markdown.tsx`: small dependency-free Markdown renderer for assistant replies
  (paragraphs, headings, lists, code fences, inline code, bold, italic, http(s) links) that builds
  React elements only — no raw HTML. User messages render as typed.
- `app/app/agent/loading.tsx` chat skeleton; icons `stop`, `arrow-up`, `arrow-down`, `sliders` in
  `components/ui.tsx`. `NewConversationForm` and the sidebar `ConversationActions` were removed.

**Tests:** `components/agent.test.ts` (12: page renders no list even when the API returns
conversations, campaign pre-select, empty state and prompts, composer accessibility and disabled send,
Enter/Shift+Enter/IME key handling, markdown for assistant only, details badge, read-only archived
thread, New chat keeps campaign, loading skeleton) and `components/chat-markdown.test.ts` (4).

**Not done / notes:** previous conversations are no longer listed on the agent page (by request);
they stay reachable by link (e.g. from Activity). No streaming (the API returns whole replies).

## 2026-12-27 — Landing page and UI refresh (owner request, not a milestone)

**Objective.** A modern public landing page that explains ZUILT and says it is just launching
("early access"), and one cohesive design system across every remaining page. Visual/UX only:
routes, data flow, API calls and behaviour are unchanged.

**Owner decision (2026-12-27).** "Early access" is **messaging only**: there is **no waitlist** — no
table, no migration, no `/api/early-access` endpoint. Every "Get early access" / "Join early access"
CTA goes to the normal sign-up page (`/register`). No database change in this PR.

**Design system** (`apps/web`)

- Tokens in `src/app/globals.css` (`@theme`, Tailwind v4 has no config file): colours (`ink`, `muted`,
  `subtle`, `line`, `line-strong`, `surface`, `brand-50…900`, `accent`), radius (`rounded-card`,
  `rounded-control`), shadows (`shadow-card`, `shadow-raised`, `shadow-glow`), a display type size,
  motion keyframes. Global focus-visible outline, `prefers-reduced-motion` turns animation off.
- Inter via `next/font/google` (`src/app/layout.tsx`, CSS variable `--font-inter`).
- Primitives in `src/components/ui.tsx` (server-safe): `Button`/`ButtonLink`/`buttonClasses`
  (variants, sizes), `Field`/`Input`, `TextAreaField`, `SelectField`, `controlClass`, `Card`,
  `CardHeader`, `PageHeader`, `PageShell`, `Badge`, `Alert` (now with icon/title), `EmptyState`,
  `Skeleton`/`PageSkeleton`, link `Tabs`, `Icon` set, `LogoMark`/`Brand`, `Spinner`.
  `src/components/ui-client.tsx`: `Dialog` (native `<dialog>`) and `ToastProvider`/`useToast`
  (provider mounted in the app shell). Existing exports kept their props.
- App shell (`app-shell.tsx`): icon navigation with active indicator, logo, account footer, blurred
  mobile top bar and drawer; same routes and access checks.

**Pages restyled.** `/` (new landing), `/login`, `/register` (new split `AuthShell`),
`/onboarding/workspace`, `/onboarding/cv` (step badges), `/app` overview (start panel + shortcuts,
no invented numbers), `/app/agent`, `/app/agent/[id]` (chat bubbles, sticky composer, empty state),
`/app/campaigns` (header, segmented tabs, empty state), `/app/campaigns/new`, `/app/campaigns/[id]`,
`/app/cv-library`, `/app/profile`, `/app/activity`, `/app/settings`, `/app/invite`,
`/app/workspaces/new`, `/app/[section]` (coming-soon sections), `/invite/[token]`, 404, error
boundary. New: `app/app/loading.tsx` (skeleton inside the shell), `app/app/error.tsx` (error inside
the shell). Onboarding deliberately has no `loading.tsx`: its pages redirect, and a loading
boundary would stream them (200 + client redirect) instead of answering 307. Shared components (campaign card, campaigns, CV library,
profile editor, opportunities, activity, settings and workspace forms, workspace switcher) moved
to the tokens and control styles.

**Landing page** (`src/app/page.tsx`, `src/components/landing.tsx`): static, server-rendered, no
client JS of its own. Sticky nav, hero with "Early access · we're just launching" badge, product
illustration built in code (labelled "Illustration of the product. Not real listings."), how it
works (4 steps), features (central agent, campaigns, CV library & verified identity, opportunity
discovery & matching, automation modes, activity; tailored applications/auto-apply and
integrations marked "Coming soon"), trust & safety, FAQ (`<details>`), final CTA, footer. Skip
link, one `h1`, decorative visuals `aria-hidden`, motion only under `motion-safe`.

**Tests.** `apps/web/src/components/landing.test.ts` (8) and `ui.test.ts` (6): server-render the
landing page and primitives (`react-dom/server`, no new dependencies; `vitest.config.ts` sets
`esbuild.jsx = automatic`). Checks: single h1/landmarks, early-access copy, **every early-access CTA
links to `/register`**, no form/email capture/`/api/early-access`, all sections and features,
"Coming soon" labels, illustration caption, no model-company/host names, field ARIA wiring, alert
roles, tabs `aria-current`. CI smoke: `/` serves the landing with `href="/register"`, unknown paths 404. The repo has no Playwright/RTL setup, so no browser tests were added.

**Results.** format, lint, typecheck, secret scan, tests (all suites incl. DB integration on a
throwaway Postgres 16), build: green. Web tests 38 → 52; total 470 → 484.

## 2026-12-27 — Backend HTTP API on Rumpty (hosting refactor)

**Built by Hark** on branch `refactor-backend-api-rumpty` (draft PR), from `main` at `dfea7f6`, after
the owner approved the design (2026-12-27 15:08 WAT). No migration; nothing ran against the live
project; no host or secret settings were touched.

**Delivered**

- `packages/api` (new, `@zuilt/api`): the M1–M8 route factories moved here from
  `apps/web/src/lib/server` (logic unchanged except auth/active-workspace plumbing); `router.ts`
  (the same 67 method + path pairs as the Next.js routes, literal-over-param, `404`/`405`
  envelopes); `cors.ts` (exact allow-list, `204` preflight, `403` for other origins, no credentials,
  `Vary: Origin`, exposed `x-request-id` / `x-zuilt-active-workspace`); `auth.ts` (bearer token parsing
  and `auth.getUser(token)` verification, once per request; `401` / hidden `502` / `429`);
  `handler.ts` (envelope, request id, allowed-origin check for writes, active-workspace hint);
  `server.ts` (`node:http` adapter, 1 MB body cap → `413`, keep-alive 65 s); `health.ts`
  (`service: "zuilt-api"`, at `/health` and `/api/health`).
- `apps/worker` is now the single Rumpty backend service: serves the API on `PORT` (default 4000)
  and runs the job loop; `health-server.ts` removed (the API serves `/health` with database +
  configuration status). `Dockerfile` and `render.yaml` (`type: web`, `healthCheckPath: /health`,
  service `zuilt-backend`) updated.
- `@zuilt/config`: web schema (`loadWebEnv` / `getWebEnv`; production requires https
  `NEXT_PUBLIC_API_URL` and `APP_URL` plus the Supabase URL/anon key; no database or provider keys),
  `CORS_ALLOWED_ORIGINS` (exact origins, required + https in production, dev default
  `http://localhost:3000`), `PORT`, `corsOrigins` in `configurationStatus`. `@zuilt/workspaces`
  exports pure subpaths `./permissions` and `./schemas`.
- `apps/web`: no direct database access and no `@zuilt/db` / `@zuilt/ai` dependency. Pages read
  through `lib/server/backend.ts` (access token from the Supabase session cookies, active-workspace
  cookie as `x-zuilt-workspace`); `getViewer` uses `GET /api/me`; the browser client
  (`lib/client/api.ts`) sends data calls to `NEXT_PUBLIC_API_URL` with the bearer token and syncs
  `x-zuilt-active-workspace` into the httpOnly cookie through the new
  `POST /api/session/active-workspace`. Sign-up/in/out, email links, `/api/health/live` and the
  session proxy stay in the web app. Runtime client config via `<ClientConfig>` in the root layout.
  ESLint forbids value imports of service packages in `apps/web`.

**Tests:** route integration suites moved to `packages/api` (bearer tokens instead of cookies); new
`cors.test.ts`, `auth.test.ts` (incl. real supabase-js against a local fake Auth API),
`router.test.ts`, `server.test.ts` (real HTTP), `server.integration.test.ts` (HTTP + CORS + bearer +
Postgres), `api-units.test.ts`; web `lib/client/api.test.ts` and auth-route tests without a database;
config tests for the web schema and CORS. CI smoke now boots the backend (and its production bundle
from prod-only `node_modules`), checks `/health`, CORS and cross-site refusals, then starts the web
app without `DATABASE_URL` and reads an invitation preview through the API.

**Owner actions (names only):** Vercel — set `NEXT_PUBLIC_API_URL`; keep `APP_ENV`, `APP_URL`,
`NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY`; remove `DATABASE_URL`, `DATABASE_SSL`,
`GEMINI_API_KEY`, `GEMINI_MODEL`, `FIRECRAWL_API_KEY`, `SERPER_API_KEY` (and
`SUPABASE_SERVICE_ROLE_KEY` if present). Rumpty — run as a web service (HTTP) with `/health`; set
`CORS_ALLOWED_ORIGINS` and keep `APP_ENV`, `APP_URL`, `DATABASE_URL`, `DATABASE_SSL`,
`NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY`, `GEMINI_API_KEY`, `GEMINI_MODEL`,
`FIRECRAWL_API_KEY`, `SERPER_API_KEY` (`PORT` is set by Rumpty).

**Deferred:** a live sign-in across Vercel → Rumpty (real Supabase token verification, real CORS
from the Vercel origin) needs the deployed services and the live project (deferred.md).

## 2026-12-27 — M8 Opportunity Discovery and Research

**Built by Hark** on branch `m8-opportunity-discovery` (PR #10), from `main` at `79c6aa0`. No live
database, search or scraping key was used; nothing ran against the live project.

**Delivered**

- Migration `20261229000000_opportunity_discovery`: `opportunity_discovery_runs`, `opportunities`,
  `opportunity_sources`, `company_research` (RLS, member SELECT only); member functions
  `request_opportunity_discovery` (1 open run per campaign, 10/member/workspace and 30/workspace per
  24 h; audited) and `set_opportunity_status` (audited); worker-only lease-checked writers
  `begin_discovery_run`, `record_discovered_opportunity` (dedupe by canonical URL key and
  title+company fingerprint), `finish_discovery_run`, `abandon_discovery_run`,
  `record_opportunity_match`, `record_company_research`; job type `opportunity.discovery`; run/job
  status sync trigger; Discovery, Research and Matching specialists runnable.
- `packages/opportunities` (new): `SerperSearchProvider` + unconfigured provider, URL
  canonicalisation / listing detection / normalisation, rule-based matching with explanations
  ("Rule-based estimate"; no AI model involved), the discovery pipeline using the M4
  Firecrawl/SSRF/robots fetcher (caps: 3 queries, 30 results, 8 page fetches, 1 s per-host gap),
  company research from search results, services and the `opportunity.discovery` worker handler.
- `packages/agent`: Discovery, Research and Matching runners; prompt updated: discovery, research and
  matching run as background specialists; the assistant never names or recommends openings
  itself. `packages/campaigns`: real `opportunitiesDiscovered` and `lastExecutionAt`.
  `packages/config`: `SERPER_API_KEY`, `SERPER_API_URL`; health reports `opportunitySearch`.
- `apps/worker`: discovery handler and providers wired (lease 300 s, 240 s discovery timeout).
- `apps/web`: `GET …/campaigns/:id/opportunities`, `POST …/opportunities/discover`,
  `POST …/opportunities/:id/status`; campaign page Opportunities panel; campaign cards show real counts.
- Config/deploy: `.env.example`, `render.yaml`; CI smoke: health reports `20261229000000`, cross-site
  discovery refused, opportunity list answers `CONFIG_ERROR` without Supabase.

**Tests** — 411 total (380 on `main` before M8), all run against throwaway Postgres (17 locally,
embedded; 16 in CI): `packages/opportunities` 28 (21 unit: search adapter, normalisation, dedupe
keys, matching, pipeline; 7 DB integration: grants/RLS/isolation, discovery and dedupe, lease
checks, rate limits, triage), agent M8 orchestration integration test, web opportunity route
integration tests (2), health and existing suites updated.

**Verified locally:** format, lint, typecheck, secret scan, all tests, production build; worker
production bundle (`pnpm --filter @zuilt/worker deploy --prod --legacy` + `node dist/main.js --once`):
idles cleanly without `DATABASE_URL`; with an unreachable database the long-running worker logs
`poll failed` and keeps polling (`--once` exits 1, as before).

**Deferred:** see [deferred.md](deferred.md) (M8): live Serper and Firecrawl calls, the migration on
the live project, a deployed worker run, browser tests of the panel, and AI-assisted matching
(matching is rule-based only).

## 2026-12-26 — M7 Agent Orchestration

**Built by** the owner's other coding agent (PR #9, head `84ecc71`: specialist registry, keyword
routing, synchronous plan records, Activity page); **reviewed and completed by Hark** on the same
branch. The PR as opened did not parse (missing `});` in the agent DB test), its CI was red, it had not
been run, and it did not meet "specialists operate in the background" or "failed specialists do not
crash unrelated tasks" (plans were recorded as already completed; nothing executed). Hark kept the
registry/routing/Activity idea and rebuilt the execution path. No live database or model was used.

**Delivered**

- Migration `20261228000000_agent_orchestration` (rewritten before merge): `background_jobs` (durable
  Postgres queue: lease token + expiry, attempts/max_attempts, run_after backoff, unique idempotency
  key; no API-role access), `agent_executions`, `agent_execution_steps` (RLS: requester-only reads;
  SELECT only); `private.record_agent_execution` (authenticated; conversation owner; validates the
  plan; SQL decides runnable vs unavailable; queues one job per runnable step; audited); worker-only
  `claim_background_jobs` (SKIP LOCKED, lease recovery, cancels jobs whose step is gone),
  `complete_background_job`, `fail_background_job` (retry with backoff, then fail only that step),
  `record_agent_step_result` (lease-checked); internal `settle_agent_execution`,
  `close_agent_step_for_job`, `agent_specialist_runnable`, `agent_specialist_unavailable_copy`.
  Audit: `agent.execution_planned`, `agent.specialist_completed|failed|cancelled`,
  `agent.execution_finished`.
- `packages/agent`: `specialists.ts` (nine roles with responsibility, inputs, outputs, permission,
  tool access, failure handling, context boundary, milestone; word-bounded routing; tool filtering;
  plan), `specialist-runners.ts` (Context, CV intelligence, Portfolio — deterministic analyses of the
  user's records), `orchestration.ts` (`createSpecialistJobHandler`: runs as the requester, 30 s
  timeout, `access_revoked` on lost access, lease-checked writes; `jobFailureReason`); the engine
  records the plan with the reply and gives the model a WORK PLAN (what runs, what is unavailable and
  must not be claimed); `listAgentExecutions` + `ConversationDetail.executions` (live status);
  `@zuilt/agent/specialists` export for client labels.
- `apps/worker`: `PostgresJobSource` (claim/complete/fail via the SQL functions, backoff 15 s → 10 min),
  `ClaimedJob.leaseToken`; `main.ts` uses the queue + specialist handler when `DATABASE_URL` is set;
  `Worker` logs instead of crashing when a failure cannot be recorded. Dependencies: `@zuilt/agent`,
  `fflate` (bundled workspace code needs it at runtime; checked with `pnpm deploy --prod` + `--once`).
- `apps/web`: `/app/activity` (`ActivityFeed`, refreshes while work is open, says when nothing has
  started for 2 min), the work plan with live step status under each reply (refreshes while open),
  `GET /api/workspaces/:id/agent/executions`; Activity removed from the "upcoming" placeholders.
- CI smoke: health reports migration `20261228000000`; `/app/activity` is gated.

**Tests** — 380 total (353 on `main` before M7), all run against throwaway Postgres (17 locally, 16 in
CI): `packages/agent/src/orchestration.integration.test.ts` (8: grants/RLS, selection and queueing,
background run on real CV/portfolio records, retry then isolated failure, timeout, lease-expiry
recovery and lost-lease refusal, access revocation and deleted-conversation cancellation, Activity
privacy and SQL validation), `specialists.test.ts` (10), `apps/worker/src/postgres-source.integration.test.ts`
(2: Worker + PostgresJobSource end to end, restart recovery), `postgres-source.test.ts` (1), worker
failure reporting (1), web API route test for plans and Activity privacy (1), navigation test updated.

**Deferred:** see [deferred.md](deferred.md) (M7). Applying the migration to the live project and the
deployed worker against Supabase are owner steps.

## 2026-12-26 — M6 Central Agent and Context Intelligence

**Inspected first:** spec §4.4, §5, §6, §10, §17, §18 (M6), §19; `docs/*`; M1–M5 on `main`
(`e39fcf7`). No `DATABASE_URL` and no `GEMINI_API_KEY` were available: nothing ran against the live
project, no other Supabase project or repository was touched, and no live model was called.
**Owner additions during M6:** a Rumpty Blueprint (`render.yaml`) for the worker only, with the web app
on Vercel (an earlier request for a web service in the Blueprint was replaced by this); handoff docs
for contributing agents (`AGENTS.md`, `docs/spec.md`, `docs/milestones.md`, PR template).

**Delivered**

- Migration `20261227000000_central_agent`: tables `agent_conversations` (owner-private),
  `agent_messages`, `agent_clarifications`, `ai_usage_events` (RLS, SELECT only, no write grants);
  `campaign_context.evidence/agent_message_id`; `professional_facts.source = 'agent'`; 11 role-checked
  `private.*` operations + internal `lock_agent_conversation`; SQL rate limits (6/min, 100/day per user
  per workspace, 500/day per workspace, one turn per conversation); audit entries.
- `packages/ai`: tool calling (`tools`, `toolCalls`, `tool` messages, thought signatures, grouped
  results, thought parts ignored); `@zuilt/ai/testing` (`TestOnlyScriptedAiProvider`).
- `packages/agent` (new): context retrieval (RLS, scope-bounded) and prompt rendering with verification
  labels and a size budget; deterministic missing/contradictory-information rules and question
  selection; `AGENT_TURN_SCHEMA` + `sanitizeTurn` (scope decided server-side, verbatim grounding of
  suggestions, reference filtering); system prompt; tool registry with `authorizeToolCall` (context
  boundary + automation permission; external actions disabled); `sendAgentMessage` engine (rate limit
  first, tool phase + structured call, honest not-configured and failure notices, usage ledger);
  conversation services (CRUD, detail, answers saved at scope, dismiss, suggestions view).
- `packages/campaigns`: `confirmCampaignContext`, `evidence` on context views, reason
  `context_not_unverified`. `packages/identity`: fact source `agent`; grounding helpers exported.
- Web: `agent-routes.ts` (8 handlers) + route files under `api/workspaces/[workspaceId]/agent/**`,
  campaign context confirm route; pages `/app/agent`, `/app/agent/[conversationId]`; `agent.tsx`
  (chat, question cards with choice/text answers and "saved to …", suggestions with confirm/reject,
  rule checks side panel, rename/delete); Agent in the navigation; campaign page links to the agent and
  shows/confirm agent suggestions with their evidence; profile badge for assistant suggestions.
- `CURRENT_MILESTONE = 'M6'`; CI smoke: migration `20261227000000`, `/app/agent*` gated, cross-site
  agent message refused.
- Docs: architecture (§2, §7.5, §9, §11d, §13, §14, §15 deployment), api (M6), deferred, README.

**Tests (Vitest), 353 total (+42):** errors 9, logger 9, config 12, ai 14 (+4 tool calling), db 14,
worker 5, workspaces 53, identity 108, campaigns 28, agent 23 unit + 12 DB integration (new), web 66
(+3: agent route integration tests; navigation updated). DB suites run against Postgres when
`TEST_DATABASE_URL` is set.

M6 coverage: grants (no direct writes, operations for `authenticated` only, internals for nobody,
`anon` unchanged, RLS everywhere); conversation privacy (other members and outsiders 404 at service,
SQL and RLS level); not-configured path (message + rules notice, no AI usage, no duplicate questions);
answers saved at the correct scope (CV choice → campaign CV selection, text → campaign context as
user-provided, workspace → profile facts) and never in the profile or a sibling campaign; answered
questions not re-asked in new conversations, still asked in other campaigns, remembered after a
conversation is deleted; dismiss; AI campaign turn (structured request, references filtered,
ungrounded suggestion dropped, grounded one stored unverified with evidence, AI question saved to the
campaign, confirm once); AI workspace turn (tool calls incl. invalid args/unknown tool, signature
round-trip, profile suggestion pending until accepted, then usable by campaigns); context boundary
for tools; AI failure and bad output (honest notice, failed usage, nothing saved); rate limits (429,
nothing stored, no limit without AI, deletion does not reset, busy 409, usage rows private); archived
campaigns read-only, campaign deletion removes its chats; SQL guards (proposals need an AI reply,
questions must stay in scope, no forged AI replies). Unit: rules for every requirement, question
selection, output guard, prompt rendering, tool authorisation with every automation mode, schemas,
error mapping, Gemini tool-calling HTTP shapes. Routes: 401 on all handlers, full flow, validation,
cross-site 403, privacy 404, 429 envelope.

**Verified locally:** format, lint, typecheck, secret scan, all tests against Postgres 17 (embedded),
web and worker production builds; migration applied on fresh databases by every DB suite.
Signed-in page rendering was not exercised in a browser (deferred).

**Issues found and fixed during M6:** clarifications created in one transaction came back in random
order (same `now()`); `created_at` now defaults to `clock_timestamp()`. CV-selection questions are
excluded from the "answered in this scope" memory, so removing a campaign's CVs asks again.

## 2026-12-26 — M5 Campaign Management

**Inspected first:** spec §3.4, §4.5, §6.3, §6.4, §11 (approval requirements), §15, §18 (M5), §19;
`docs/*`; M1–M4 on `main` (`80993d3`). No `DATABASE_URL` was available, so nothing ran against the
live project; no other Supabase project or repository was touched. **Owner addition during M5:** a
per-campaign automation mode (ask first by default / limited / fully automated; only owners/admins may
enable automation; recorded and audited now, enforced in M9/M10) — this replaced the planned
`weekly_application_limit` setting, which the limited mode's daily cap supersedes.

**Delivered**

- Migration `20261226000000_campaign_management`: tables `campaigns`, `campaign_cvs`,
  `campaign_context` (RLS, member SELECT only, no write grants, composite workspace FKs, honesty
  constraints on salary, archive state, automation limits, §6.4 source/verification/confidence);
  `professional_facts.campaign_id` + `scope = 'campaign'`; 13 role-checked `private.*` operations
  (create/update/status/automation/delete campaign, set CVs, context CRUD, campaign fact CRUD +
  promote); internal helpers (locks, jsonb parsing, list/host validators) and the
  `campaign_cvs_keep_primary` trigger; M4's `update/review/delete_professional_fact` and
  `insert_extracted_facts` re-created to keep campaign facts out of identity paths; audit entries for
  every change.
- `packages/campaigns` (new): `model.ts` (vocabularies, limits, lifecycle `nextStatus`,
  `campaignPermissions`, `canSetAutomationMode`, automation copy, `approvalDecision` /
  `campaignRequiresApproval`, `destinationHost`), `schemas.ts` (strict zod inputs, list
  normalisation, salary/automation refinements, `toCampaignFields`), `service.ts` (list/get/create/
  update/status/automation/delete, CV selection, context, campaign facts, promotion,
  `getCampaignContext` bundle with reuse-consent filtering), `errors.ts`. Subpath
  `@zuilt/campaigns/model` for client components.
- `packages/identity`: `FactView.scope` includes `campaign` + `campaignId`; `getProfile` and the
  profile fact routes ignore campaign facts; `toFact` / `FactRow` exported.
- Web: `lib/server/campaign-routes.ts` (15 handlers) and 10 route files under
  `api/workspaces/[workspaceId]/campaigns/**`; pages `/app/campaigns` (cards per spec §4.5, current /
  archived views), `/app/campaigns/new`, `/app/campaigns/[campaignId]` (CV picker, target and
  preferences, automation with plain-language consequences, context, campaign-only facts with "Add to
  profile", reusable profile information, lifecycle + typed-name delete); components
  `campaign-card.tsx`, `campaigns.tsx`; `FactForm`/`SourceBadge`/`firstError` exported from
  `profile-editor.tsx`; navigation: Campaigns is live; client `api()` supports `PUT`.
- `packages/config`: `CURRENT_MILESTONE = 'M5'`. CI web smoke: health reports `20261226000000`,
  campaign pages gated, cross-site campaign creation refused.
- Docs: architecture (§2, §7.4, §11b, §11c, §13, §14), api (M5 section), deferred, README.

**Tests (Vitest), 311 total (+32):** errors 9, logger 9, config 12, ai 10, db 14, worker 5,
workspaces 53, identity 108, campaigns 16 unit + 12 DB integration, web 63 (incl. 4 new M5 route
integration tests and the updated navigation tests). 93 run against Postgres when
`TEST_DATABASE_URL` is set.

M5 DB coverage: no direct writes on the new tables; new operations executable by `authenticated`
only, internals by nobody, `anon` still only the invite preview; RLS on every public table; create
with every attribute and re-read equality (settings persist exactly); SQL-level validation (unknown
keys, missing target, incomplete/inverted salary, bad enums, duplicate/padded list items, wrong types,
target/excluded overlap); case-insensitive name uniqueness per workspace; partial update + audit of
changed fields, no audit on no-op; isolation across workspaces at service, SQL-function and RLS
level; full lifecycle incl. invalid transitions, archived read-only for every write path, member vs
creator vs admin for archive/delete, delete only when not active and with the exact name, cascade of
context/facts; CV selection per campaign (independent campaigns, cross-workspace CV refused, CV
without uploaded version refused, shape checks, new CV version picked up, primary promoted when the
primary CV is deleted); context CRUD scoped to its campaign; campaign facts absent from the profile
and other campaigns, untouchable through identity paths, not blocking CV suggestions, explicit
promotion once (`fact_exists` on repeat); campaign bundle uses only verified identity facts and
portfolio data only while reuse is authorised (revocation removes it); automation: member refused
(service and SQL), owner creates fully automated in one transaction, admin sets limited, invalid
limited settings refused in SQL, member lowers to ask-first, who/when recorded, audit only on change;
campaign limit. Unit coverage: schemas, `toCampaignFields`, state machine table, permission matrix,
`campaignRequiresApproval` (default, full, paused/archived, unknown action, limited by action /
destination incl. subdomains and look-alike domains / cap / missing usage), destination parsing,
error mapping. Route coverage: 401 on all 15 handlers; full create → list → patch → CVs → context →
facts → promote → pause → delete flow; automation permissions and validation; outsider 404,
malformed id 404, cross-site 403, unknown field 400, bad filter 400, duplicate name 409.

**Verified locally:** format, lint, typecheck, secret scan, all tests against Postgres 17, production
build; migrations on a fresh database and re-run (idempotent); `next start` smoke: `/api/health`
reports milestone M5 and migration `20261226000000`, `/app/campaigns*` redirect when signed out,
cross-site campaign POST → 403. Signed-in page rendering was not exercised in a browser (deferred).

**Issues found and fixed during M5:** host validation accepted IP-like names such as `10.0.0.1x`
(last label must now start with a letter, in zod and SQL); a stale incremental `tsc` cache hid two
strictness errors in a test that `next build` caught.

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

## 2026-12-29 — One-flow chat, phase 2: attach your CV in the chat

**Why (owner, 2026-12-29):** the CV Library page and the onboarding CV step were removed in phase 1;
a CV now arrives where everything else happens — in the chat — and is used straight away, with no
review or "confirm your identity" step.

**What the member does:** clicks the paperclip in the composer (or drops a PDF/DOCX anywhere on the
chat). The chat shows the file and one status line, "Uploading your CV…" → "Checking the file…" →
"Reading your CV…", then sends "Attached my CV “file.pdf”." The assistant answers with a short
profile summary (skills, roles, years, location, 5–8 search keywords) and a 2–3 bullet search plan.
Location: what the member said in the chat wins, then the CV's city, otherwise it asks once. It
never asks to confirm the CV. A CV that cannot be read is stored and the chat says why in plain
words.

**Changed:**

- `packages/identity/src/pipeline.ts`: `useCvVersion` — reads the version (when reading is
  configured and not done yet), then accepts every unreviewed fact from that version through the
  audited `private.review_professional_fact` (same audit as a manual review; rejected facts stay
  rejected; campaign-scoped facts untouched). Reading problems are returned, not thrown.
- `packages/identity/src/extraction/structure.ts`: CV reading asks the model for low thinking.
- `packages/api`: `POST …/cvs/:cvId/versions/:versionId/use` (`useCvVersion`); 95 routes.
- `packages/agent/src/assistant/{prompt,engine}.ts`: CV rules in the prompt; the first status line
  of a turn whose message starts "Attached my CV" is "Reading your CV…".
- Web: `lib/client/cv-upload.ts` (file checks, upload → complete → use, the message to send);
  `components/agent.tsx` (attach button, drop anywhere, upload status in the thread, a new chat
  started by attaching a CV); `/onboarding/cv` now marks the step done and goes to the chat; the
  "Step 1 of 2" badge on the workspace step is gone. Removed `components/cv-library.tsx`,
  `components/onboarding-cv.tsx` and `SkipCvButton`.

**Tests:** `useCvVersion` (identity integration: accepts every fact with an audit row, keeps
rejected ones, not-configured and failed reads), the `use` route (API integration), route count
95, the prompt's CV rules, the upload helper (`cv-upload.test.ts`: file checks, title, message,
upload → complete → use, storage failure, refused step) and the attach button in both composers.
Totals in the PR.

**Migrations:** none. **Env:** none.
