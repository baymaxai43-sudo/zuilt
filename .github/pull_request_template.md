<!--
One milestone per PR, branch `mN-<name>`, opened as a draft. Follow AGENTS.md.
Fill every section (spec §19 "Milestone reporting format"). Be exact: files, migrations, counts.
-->

## Milestone objective

<!-- Which milestone (M?) and what it is for, from docs/milestones.md. -->

## Features implemented

## Database changes

<!-- Migration file name(s), tables, RLS policies, private.* functions, audit actions. -->

## API changes

<!-- New/changed endpoints, request/response shapes, error reasons. docs/api.md updated? -->

## Frontend changes

## Integrations added

<!-- Real calls vs. interface only; what is "not configured" without credentials. -->

## Tests executed

<!-- Commands run and where (local Postgres version, CI). -->

## Test results

<!-- Totals per package, new tests, CI run link. -->

## Deferred tests

<!-- Anything that could not be tested and why (also recorded in docs/deferred.md). -->

## Known limitations

## Remaining work

## Completion status

### Success criteria (from docs/milestones.md for this milestone)

- [ ] <!-- criterion 1 -->
- [ ] <!-- criterion 2 -->

### Checklist

- [ ] `pnpm format:check`, `pnpm lint`, `pnpm typecheck`, `pnpm check:secrets`, `pnpm test`, `pnpm build` pass
- [ ] New tables have RLS, no direct write grants; writes via role-checked `private.*` functions with audit log
- [ ] Unit, API route and Postgres DB integration tests added (grants, RLS, isolation)
- [ ] No secrets, no live-database runs, no mock data presented as real; honest "not configured" states
- [ ] AI calls (if any) go through `@zuilt/ai`, are rate limited and recorded in `ai_usage_events`
- [ ] External actions (if any) pass `authorizeToolCall` / `campaignRequiresApproval`
- [ ] Docs updated: implementation-log (entry + "resume here"), architecture, api, deferred, milestones, README
- [ ] Draft PR; not merged, not marked ready, no branch deleted (the reviewer does that)
