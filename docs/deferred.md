# Deferred work, tests and open requirements

Kept current at every milestone (spec §19 rules 11 and 19).

## Deferred tests

| Test                                                                                                                                                 | Why deferred                                                                                                                                                                                            | Planned                                                               |
| ---------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| Migrations against a real Supabase project (`supabase db push` / `pnpm db:migrate` on hosted Postgres)                                               | No project credentials provided for M1; CI uses vanilla Postgres 16 + shim                                                                                                                              | When the owner provides a dedicated ZUILT Supabase project            |
| `/api/health` against hosted Supabase (TLS, pooler on port 6543)                                                                                     | Same                                                                                                                                                                                                    | Same                                                                  |
| Live Gemini call through `GeminiProvider`                                                                                                            | No `GEMINI_API_KEY`; generation intentionally not implemented in M1                                                                                                                                     | M6                                                                    |
| Live Supabase Auth: sign-up, confirmation email (`/auth/callback`, `/auth/confirm`), sign-in, token refresh in `proxy.ts`, sign-out                  | No ZUILT Supabase project configured. Covered by a local fake of the Auth HTTP API (gateway test) and an in-memory gateway (route tests); a manual `next start` smoke against a fake Auth server passed | When the owner provides a dedicated ZUILT Supabase project            |
| M2 migration on hosted Supabase: triggers on `auth.users`, `postgres` role can `SET ROLE authenticated`, default Supabase grants revoked as intended | Same; verified only on Postgres 16 (CI) / 17 (local) with the shim                                                                                                                                      | Same; run `pnpm db:migrate` then the RLS suite pattern with real JWTs |
| RLS through PostgREST with a real user JWT (supabase-js data calls)                                                                                  | App does not use the Data API for these tables; tested via `SET ROLE` + claims, which is the same mechanism                                                                                             | With the live project (one smoke query per table)                     |
| Supabase Auth rate limits when sign-in runs server-side (all requests share the server IP)                                                           | Needs a live project to observe                                                                                                                                                                         | Same; see Known gaps                                                  |
| Deployed environment smoke test (hosting provider)                                                                                                   | No hosting target chosen/configured                                                                                                                                                                     | When a deployment target is set up                                    |

## Not implemented yet (by milestone)

- **M2 (delivered, see implementation log).** Not in M2 by design: invitation **emails** (M10
  integrations; the inviter shares the link), password reset / change email / OAuth providers,
  workspace context initialisation and the assistant introduction (spec §5 steps 5 and 8 → M6),
  CV upload in onboarding (M4; the step is a skip-only stub). `SUPABASE_SERVICE_ROLE_KEY` remains
  optional (unused).
- **M3** Workspace switcher (writes the existing `zuilt_active_workspace` cookie), settings (rename,
  delete), member management (list, change role, remove, leave, ownership transfer / last-owner
  invariant), wider role-based authorization. M2 already enforces workspace isolation with RLS and
  tests it.
- **M4** Professional identity, CV upload/extraction/versioning (private storage, signed URLs),
  portfolio extraction with SSRF protection.
- **M5** Campaigns and campaign-scoped context.
- **M6** Assistant chat, context engine, clarification questions, real Gemini integration
  (`GEMINI_API_KEY` required when AI features are enabled).
- **M7** Orchestrator and specialist registry.
- **M8** Opportunity discovery (search providers, Firecrawl), normalization, dedupe, matching.
- **M9** Application drafting and approvals.
- **M10** OAuth integrations, email, durable Postgres-backed queue (replaces `UnconfiguredJobSource`).
- **M11** Credit ledger, plans, payments.
- **M12** Analytics, monitoring, security review, launch readiness.

## Known gaps

- Rate limiting is not implemented (no endpoints that need it yet); hook point is `createApiRoute`.
- Key-based log redaction is intentionally broad: any key containing `token`, `session`, `secret` etc. is
  redacted, so a harmless field like `tokenCount` is hidden too. Name such fields without those words
  (e.g. `inputUnits`) or narrow the pattern with a test when it matters.
- No hosting/deployment configuration yet.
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
- **M2:** the UI has no visual regression / browser tests; pages were verified by HTTP smoke tests.
