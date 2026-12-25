# Deferred work, tests and open requirements

Kept current at every milestone (spec §19 rules 11 and 19).

## Deferred tests

| Test                                                                                                   | Why deferred                                                               | Planned                                                    |
| ------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------- | ---------------------------------------------------------- |
| Migrations against a real Supabase project (`supabase db push` / `pnpm db:migrate` on hosted Postgres) | No project credentials provided for M1; CI uses vanilla Postgres 16 + shim | When the owner provides a dedicated ZUILT Supabase project |
| `/api/health` against hosted Supabase (TLS, pooler on port 6543)                                       | Same                                                                       | Same                                                       |
| Live Gemini call through `GeminiProvider`                                                              | No `GEMINI_API_KEY`; generation intentionally not implemented in M1        | M6                                                         |
| RLS policy tests with `authenticated`/`anon` roles and JWT claims                                      | No tables/policies exist yet; shim is in place                             | M2/M3                                                      |
| Deployed environment smoke test (hosting provider)                                                     | No hosting target chosen/configured                                        | When a deployment target is set up                         |

## Not implemented yet (by milestone)

- **M2** Registration, login, logout, sessions (Supabase Auth); workspace creation and invitations;
  onboarding. `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY`,
  `SUPABASE_SERVICE_ROLE_KEY` become required.
- **M3** Workspace switcher, settings, members, role-based authorization, isolation tests.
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

## Known gaps in M1

- Rate limiting is not implemented (no endpoints that need it yet); hook point is `createApiRoute`.
- Key-based log redaction is intentionally broad: any key containing `token`, `session`, `secret` etc. is
  redacted, so a harmless field like `tokenCount` is hidden too. Name such fields without those words
  (e.g. `inputUnits`) or narrow the pattern with a test when it matters.
- No hosting/deployment configuration yet.
- `/api/health` is public; it exposes configuration booleans outside production only.
