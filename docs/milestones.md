# Milestones

Status of every milestone, what each must deliver and how it is judged complete (copied from
[spec.md](spec.md) §18), plus the owner decisions already made. Keep this file current: the reviewer
updates statuses when a milestone PR is merged.

| Milestone                                       | Status                                                | PR     | Merge commit                           |
| ----------------------------------------------- | ----------------------------------------------------- | ------ | -------------------------------------- |
| M1 — Foundation and Architecture                | Done                                                  | PR #1  | `3590fe0`                              |
| M2 — Authentication and Workspace Creation      | Done                                                  | PR #2  | `6444ad6`                              |
| M3 — Workspace Management                       | Done                                                  | PR #3  | `7e6b4e6`                              |
| M4 — Professional Identity and CV Library       | Done (live Supabase/Gemini/Firecrawl checks deferred) | PR #4  | `80993d3`                              |
| M5 — Campaign Management                        | Done (live Supabase checks deferred)                  | PR #5  | `e39fcf7`                              |
| M6 — Central Agent and Context Intelligence     | Done (live Supabase/Gemini checks deferred)           | PR #6  | squash merge of PR #6 (see `git log`)  |
| M7 — Agent Orchestration                        | Done (live Supabase/worker checks deferred)           | PR #9  | squash merge of PR #9 (see `git log`)  |
| M8 — Opportunity Discovery and Research         | Done (live Serper/Firecrawl/worker checks deferred)   | PR #10 | squash merge of PR #10 (see `git log`) |
| M9 — Application Intelligence and Approvals     | In review                                             | draft  | —                                      |
| M10 — Integrations and Durable Execution        | Not started                                           | —      | —                                      |
| M11 — Credits and Billing                       | Not started                                           | —      | —                                      |
| M12 — Analytics, Security, and Launch Readiness | Not started                                           | —      | —                                      |

## Owner decisions (binding unless the owner changes them)

- **Automation permission per campaign** (M5): `approval_required` — ask before every external
  action (default); `limited` — act without asking only for allowed action types, only to allowed
  destinations, at most a daily cap; `full` — act without asking. Only owners/admins may enable
  `limited`/`full`. M9/M10 must call `campaignRequiresApproval` (`@zuilt/campaigns/model`) before every
  external action, count actions per day transactionally and record the authorisation with each action.
- **Product goal for M7–M8: work like an automated Jobberman.** Agents find jobs, match them to the
  user's CV and campaign, tailor applications and apply — within the campaign's automation permission.
- **Hosting (updated 2026-12-27):** web app on **Vercel** (Root Directory `apps/web`, Next.js) with
  no database or provider keys; the **backend on Rumpty** as one service (`apps/worker`: the HTTP API
  from `packages/api` + the job worker) via `render.yaml` / the root `Dockerfile`. The web app calls
  the API with the user's Supabase access token (bearer); CORS is an exact allow-list
  (`CORS_ALLOWED_ORIGINS`). Draft PR "Backend API on Rumpty" is **In review**. Migrations are a manual
  step; CI never touches the live database.
- **AI:** Gemini only (`GEMINI_API_KEY`, `GEMINI_MODEL`; the owner sets the model in the environment — the code default
  `gemini-2.5-flash` is retired and only a fallback when `GEMINI_MODEL` is unset) behind the
  `AiProvider` abstraction; no fallback provider. Never name the model's company in user-facing copy.
  Without a key, features say "not configured" — never fake AI output.
- **Queue:** Postgres-backed durable queue preferred (no Redis).
- **Rate limiting** on every AI-calling endpoint (per user and per workspace). M6 does this in SQL
  (`private.begin_ai_call`, ledger `ai_usage_events`); new AI features must use the same ledger.
- **Autopilot (2026-12-28):** default is always ask before any external action. "Autopilot" is the
  UI name for the existing `limited` ("Autopilot within limits") and `full` ("Autopilot") modes:
  approvals are granted automatically without prompting and still fully written to the audit log;
  the UI shows clearly when Autopilot is on, with an easy switch back to "Ask first". In M9 approval
  records intent only; nothing is sent before M10.
- **Merging:** the owner approved merging each of M5–M10 once CI is green. From M7 a coding agent
  opens each milestone PR; Hark reviews and merges.

## M1 — Foundation and Architecture

Status: **Done** — PR #1

**Deliver**

- Repository structure.
- Application configuration.
- Database foundation.
- Environment variable validation.
- API structure.
- Logging.
- Error handling.
- CI checks.
- Architecture documentation.

**Completion (success criteria)**

- Applications start correctly.
- Database connects.
- Migrations run.
- Type checks and linting pass.
- No secrets are committed.

## M2 — Authentication and Workspace Creation

Status: **Done** — PR #2

**Deliver**

- Registration.
- Login.
- Logout.
- Session management.
- Workspace creation.
- Workspace invitations.
- Initial onboarding.

**Completion (success criteria)**

- New users can register.
- Users without workspaces must create or join one.
- Workspace membership is validated server-side.

## M3 — Workspace Management

Status: **Done** — PR #3

**Deliver**

- Workspace dropdown.
- Workspace switching.
- Workspace settings.
- Member management.
- Role-based authorization.
- Workspace isolation.

**Completion (success criteria)**

- Users can switch between workspaces.
- Data remains isolated.
- Unauthorized workspace access is rejected by the backend and database policies.

## M4 — Professional Identity and CV Library

Status: **Done (live Supabase/Gemini/Firecrawl checks deferred)** — PR #4

**Deliver**

- Professional profile.
- CV upload.
- CV extraction.
- CV versioning.
- Portfolio links.
- Portfolio extraction.
- User review and correction.

**Completion (success criteria)**

- Multiple CVs can be stored.
- Extracted facts are traceable.
- Failed extraction does not corrupt existing records.
- Users control how professional information is reused.

## M5 — Campaign Management

Status: **Done (live Supabase checks deferred)** — PR #5

Notes: Owner addition: per-campaign automation mode (see decisions). Delivered as recorded/audited setting; enforcement is M9/M10.

**Deliver**

- Campaign creation.
- Target role and location.
- Campaign preferences.
- CV association.
- Campaign-specific context.
- Campaign lifecycle management.

**Completion (success criteria)**

- Campaigns are independent.
- Each campaign has a clear target.
- Campaign-specific CV selection works.
- Campaign settings persist correctly.

## M6 — Central Agent and Context Intelligence

Status: **Done (live Supabase/Gemini checks deferred)** — PR #6

Notes: Delivered with SQL rate limits on AI turns, read-only tool calling and the automation gate (`authorizeToolCall`). Also in PR #6: Rumpty Blueprint (worker only) and these handoff docs.

**Deliver**

- Agent chat interface.
- Conversation persistence.
- Context retrieval.
- Missing-information detection.
- Clarification questions.
- Context storage and review.
- Gemini integration.

**Completion (success criteria)**

- Agent can retrieve authorized workspace information.
- Agent asks necessary questions.
- Answers are saved at the correct scope.
- Missing information is never silently fabricated.
- Gemini is the only active test provider.

## M7 — Agent Orchestration

Status: **Done (live Supabase/worker checks deferred)** — PR #9

Notes: Specialist registry (all nine roles) and routing in `packages/agent`; Postgres-backed queue
(`background_jobs`) and worker handler run the Context, CV intelligence and Portfolio specialists in
the background as the requesting member; one job per specialist with retries, leases and failure
isolation; progress in the chat and `/app/activity`. Discovery/Research/Matching (M8),
Application/Communication (M9) and Follow-up (M10) are registered and shown as not available yet.

**Deliver**

- Central orchestrator.
- Specialist registry.
- Task routing.
- Specialist execution.
- Context boundaries.
- Progress reporting.

**Completion (success criteria)**

- Appropriate specialists are selected.
- Specialists operate in the background.
- User sees central assistant activity.
- Failed specialists do not crash unrelated tasks.

## M8 — Opportunity Discovery and Research

Status: **Done (live Serper/Firecrawl/worker checks deferred)** — PR #10

Notes: Jobberman-style discovery per campaign. Migration `20261229000000_opportunity_discovery`
(opportunities, opportunity_sources, company_research, opportunity_discovery_runs; RLS; lease-checked
worker writers; rate-limited, audited member functions; job type `opportunity.discovery`). Package
`@zuilt/opportunities`: search adapter (Serper; "not configured" without a key), listing-page
retrieval through the M4 SSRF/robots-safe Firecrawl fetcher, normalisation, per-campaign dedupe
(canonical URL + title/company fingerprint), company research notes from search results, and
**rule-based** matching with explanations (labelled "Rule-based estimate"; no AI in M8, so no usage
ledger entries yet). Discovery, Research and Matching are runnable specialists in the M7 registry.
Campaign page Opportunities panel (discover, triage: shortlist / dismiss) and real campaign card
counts. AI-assisted matching is deferred (see [deferred.md](deferred.md)).

**Deliver**

- Search integration.
- Opportunity ingestion.
- Normalization.
- Deduplication.
- Company research.
- Campaign-based matching.

**Completion (success criteria)**

- Real opportunity sources are recorded.
- Duplicate opportunities are detected.
- Matching explanations are available.
- Invalid or unverifiable listings are handled safely.

## M9 — Application Intelligence and Approvals

Status: **In review** — draft PR (branch `m9-applications`)

Notes: Applications per opportunity with the campaign's CV version; grounded AI drafts (CV
tailoring, cover letters, answers, outreach/follow-up messages) with deterministic grounding checks;
approvals for every external action enforced in SQL (`private.approval_decision` mirrors
`campaignRequiresApproval`), Autopilot (limited/full) auto-grants with full audit; tracking stages;
Application and Communication specialists runnable. Nothing is sent: execution is M10. Migration
`20261230000000_application_intelligence.sql` (not applied live).

**Deliver**

- CV tailoring.
- Cover letter generation.
- Application drafting.
- Communication drafting.
- Approval interface.
- Application tracking.

**Completion (success criteria)**

- Applications use the correct campaign context.
- Generated claims are grounded in user information.
- External actions require authorization.
- Approval and rejection are auditable.

## M10 — Integrations and Durable Execution

Status: **Not started**

Notes: Postgres-backed durable queue (no Redis) in the worker on Rumpty; must enforce the automation permission inside the execution transaction.

**Deliver**

- OAuth integrations.
- Email connectivity.
- Background queue.
- Durable execution.
- Retry mechanisms.
- Follow-up management.
- Execution recovery.

**Completion (success criteria)**

- Jobs survive application restarts.
- Duplicate actions are prevented.
- Failed jobs can recover.
- External integrations are permission-controlled.

## M11 — Credits and Billing

Status: **Not started**

**Deliver**

- Credit ledger.
- Usage tracking.
- Plans.
- Payment integration.
- Billing history.
- Transactional deductions.

**Completion (success criteria)**

- Credits are deducted accurately.
- Duplicate charges are prevented.
- Payment status is reconciled.
- Users can inspect their usage.

## M12 — Analytics, Security, and Launch Readiness

Status: **Not started**

**Deliver**

- Analytics.
- Operational monitoring.
- Security review.
- Performance optimization.
- Full regression testing.
- User documentation.
- Production readiness review.

**Completion (success criteria)**

- Critical authorization tests pass.
- Workspace isolation is verified.
- Background execution recovery is tested.
- Payment and approval flows are verified.
- Critical defects are resolved.
- Deferred external-integration tests are explicitly documented.
