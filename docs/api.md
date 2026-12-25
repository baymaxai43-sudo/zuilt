# ZUILT API

Base path: `/api`. All responses are JSON with `cache-control: no-store` and an `x-request-id` header.

## Envelope

Success:

```json
{ "ok": true, "data": { "...": "..." }, "requestId": "req_7f1c..." }
```

Failure:

```json
{
  "ok": false,
  "error": {
    "code": "VALIDATION_ERROR",
    "message": "The request is invalid.",
    "requestId": "req_7f1c...",
    "details": [{ "path": "email", "message": "Invalid email address", "code": "invalid_format" }]
  }
}
```

`details` is present only for client-caused (4xx) errors that carry it. 5xx errors always use the
generic message for their code.

### Error codes

| Code                  | HTTP | Meaning                                         |
| --------------------- | ---- | ----------------------------------------------- |
| `VALIDATION_ERROR`    | 400  | Input failed validation (`details` lists paths) |
| `BAD_REQUEST`         | 400  | Request could not be processed                  |
| `UNAUTHENTICATED`     | 401  | Sign-in required                                |
| `FORBIDDEN`           | 403  | Not allowed (role, cross-site request, …)       |
| `NOT_FOUND`           | 404  | No such resource or route                       |
| `METHOD_NOT_ALLOWED`  | 405  | Method not supported                            |
| `CONFLICT`            | 409  | Conflicts with current state                    |
| `RATE_LIMITED`        | 429  | Too many requests                               |
| `INTERNAL_ERROR`      | 500  | Unexpected error                                |
| `CONFIG_ERROR`        | 500  | Server misconfiguration                         |
| `NOT_IMPLEMENTED`     | 501  | Feature not available yet                       |
| `UPSTREAM_ERROR`      | 502  | A dependency failed                             |
| `SERVICE_UNAVAILABLE` | 503  | Temporarily unavailable                         |

### Request ids

Send `x-request-id` (1–64 chars of `A-Z a-z 0-9 . _ -`) to correlate logs; otherwise one is generated.

## Endpoints

### `GET /api/health`

Liveness plus database readiness. No authentication.

| Situation                        | HTTP | `data.status` | `data.checks.database`                                                    |
| -------------------------------- | ---- | ------------- | ------------------------------------------------------------------------- |
| Database reachable               | 200  | `ok`          | `{ "status": "up", "latencyMs": 12, "migration": "20261225000000" }`      |
| `DATABASE_URL` not set           | 200  | `degraded`    | `{ "status": "not_configured" }`                                          |
| Database unreachable / timed out | 503  | `unhealthy`   | `{ "status": "down", "latencyMs": 2000, "reason": "timeout" \| "error" }` |
| Invalid environment              | 500  | —             | error envelope, code `CONFIG_ERROR`                                       |

Example (development, no database configured):

```json
{
  "ok": true,
  "data": {
    "status": "degraded",
    "service": "zuilt-web",
    "version": "0.1.0",
    "milestone": "M3",
    "environment": "development",
    "time": "2026-12-25T13:52:00.000Z",
    "uptimeSeconds": 6,
    "checks": { "app": { "status": "up" }, "database": { "status": "not_configured" } },
    "configuration": {
      "database": false,
      "supabase": false,
      "supabaseServiceRole": false,
      "ai": false
    }
  },
  "requestId": "req_..."
}
```

`configuration` (booleans only, never values) is omitted when `APP_ENV=production`. `migration` is the
latest version in `supabase_migrations.schema_migrations`, or `null` when unreadable.

### `GET /api/health/live`

Liveness only; never touches the database. Always `200 { "ok": true, "data": { "status": "up" } }`
while the process serves requests.

## Authentication and conventions (M2)

- **Session:** Supabase Auth cookies (`sb-<project>-auth-token*`, `SameSite=Lax`), set by
  `/api/auth/login`, `/api/auth/register` (when no email confirmation is needed) and the email-link
  handlers. Routes marked **auth** answer `401 UNAUTHENTICATED` without a valid session.
- **Writes** (`POST`/`PATCH`/`DELETE`) must be same-origin (`Origin` = app origin or `APP_URL`, or
  `Sec-Fetch-Site` not `cross-site`), else `403 FORBIDDEN`. Bodies must be `application/json`
  (≤ 16 KB), else `400 BAD_REQUEST`. Unknown fields → `400 VALIDATION_ERROR`.
- **Workspace routes** check membership server-side first. Not a member, unknown id or malformed id →
  `404 NOT_FOUND` (existence is not revealed). Member without the required role → `403 FORBIDDEN`.
- **Domain errors** carry `details.reason`: `not_authenticated`, `forbidden`, `email_not_confirmed`,
  `invitation_email_mismatch` (403); `workspace_not_found`, `invitation_not_found` (404);
  `already_member`, `invitation_used`, `invitation_revoked`, `invitation_expired`, `workspace_required`
  (409); `invalid_*` (400). M3 adds `member_not_found` (404), `last_owner`, `cannot_remove_self`,
  `already_owner`, `cannot_transfer_to_self` (409), `invalid_member_role`, `workspace_name_mismatch`
  (400). Auth errors: `invalid_credentials` (401), `email_not_confirmed` (403),
  `user_already_exists` (409), `weak_password` (400), `rate_limited` (429), `link_invalid` (400).
- `Membership` = `{ workspaceId, name, slug, role: "owner"|"admin"|"member", joinedAt }`.

### `POST /api/auth/register`

Body `{ email, password (8–72 chars), displayName? (1–80), next? }`. `201`:
`{ status: "signed_in" | "confirmation_required", next }`. With email confirmation on (Supabase
default) no session is created and Supabase emails a link to `/auth/callback?next=<next>`. The answer
is the same whether or not the address already has an account.

### `POST /api/auth/login`

Body `{ email, password, next? }`. `200 { user: { id, email }, next }` and session cookies. `next` is a
sanitised same-site path (default `/app`). Wrong credentials → `401` (`invalid_credentials`);
unconfirmed email → `403`.

### `POST /api/auth/logout`

Body `{}`. Ends this browser's session (local scope), clears session and active-workspace cookies.
`200 { signedOut: true }`, also when already signed out.

### `GET /auth/callback?code=…&next=…` and `GET /auth/confirm?token_hash=…&type=…&next=…`

Email-link handlers (not under `/api`). `303` to `next` with session cookies, or to
`/login?error=link_invalid`.

### `GET /api/me` — auth

`200 { user: { id, email, displayName, emailConfirmed }, onboarding: { cvStatus, completedAt },
memberships: Membership[], activeWorkspaceId, needsWorkspace, needsOnboarding }`.

### `GET /api/me/invitations` — auth

Open, unexpired invitations addressed to the caller's **confirmed** email, excluding workspaces they
already belong to: `200 { invitations: [{ id, workspaceId, workspaceName, role, expiresAt,
invitedByName }] }`.

### `GET /api/workspaces` — auth

`200 { workspaces: Membership[], activeWorkspaceId }`.

### `POST /api/workspaces` — auth

Body `{ name }` (whitespace collapsed, 1–80 chars). The caller becomes `owner`; the workspace becomes
active (httpOnly cookie). `201 { workspace: Membership }`.

### `GET /api/workspaces/:workspaceId` — auth, member

`200 { workspace: Membership, details: { createdAt, updatedAt }, permissions }` — `workspace` is the
caller's membership (unchanged from M2); `details` and `permissions` were added in M3 (additive).
`permissions` = `{ canEditSettings, canInvite, canManageMembers, canManageOwners,
canTransferOwnership, canDeleteWorkspace }` for the caller's role (informational; every action is
re-checked server-side).

### `POST /api/workspaces/active` — auth, member

Switch the active workspace. Body `{ workspaceId }`. Membership is checked first; a non-member or
unknown id → `404` and the cookie is not changed. `200 { workspace: Membership, activeWorkspaceId }`
and the httpOnly `zuilt_active_workspace` cookie.

### `PATCH /api/workspaces/:workspaceId` — auth, owner/admin

Rename. Body `{ name }` (whitespace collapsed, 1–80 chars). The slug does not change.
`200 { workspace: Membership, details: { id, name, slug, createdAt, updatedAt } }`. Member → `403`;
non-member → `404`. Audited as `workspace.renamed`.

### `DELETE /api/workspaces/:workspaceId` — auth, owner

Body `{ confirmName }`, which must equal the current name exactly (else `400
workspace_name_mismatch`). Deletes the workspace with its memberships and invitations for everyone.
`200 { deleted: true, activeWorkspaceId }` — the active cookie moves to the caller's next workspace
or is cleared (`null`). Admin/member → `403`. Audited as `workspace.deleted`.

### `GET /api/workspaces/:workspaceId/members` — auth, member

`200 { members: [{ userId, email, displayName, role, joinedAt }] }`, owners first, then admins, then
members, each in join order.

### `PATCH /api/workspaces/:workspaceId/members/:userId` — auth, owner/admin

Body `{ role: "owner" | "admin" | "member" }`. Admins may set `admin`/`member` on non-owners
(including themselves); only owners may grant `owner` or change an owner's role. Demoting the last
owner → `409 last_owner`. Target not in this workspace (or malformed id) → `404`. Unchanged role is a
no-op. `200 { member }`. Audited as `workspace.member_role_changed`.

### `DELETE /api/workspaces/:workspaceId/members/:userId` — auth, owner/admin

Remove someone else (yourself → `409 cannot_remove_self`; use leave). Admins cannot remove owners
(`403`). `200 { removed: true }`; the person loses access immediately. Audited as
`workspace.member_removed`.

### `POST /api/workspaces/:workspaceId/leave` — auth, member

Body `{}`. The last owner → `409 last_owner` (transfer ownership, add an owner, or delete the
workspace). `200 { left: true, activeWorkspaceId }` — the active cookie moves to the next
workspace or is cleared. Audited as `workspace.member_left`.

### `POST /api/workspaces/:workspaceId/transfer-ownership` — auth, owner

Body `{ userId }` of another member who is not already an owner (`409 already_owner`; yourself →
`409 cannot_transfer_to_self`). In one transaction the target becomes `owner` and the caller
`admin`. `200 { members }`. Audited as `workspace.ownership_transferred` plus two
`workspace.member_role_changed` entries.

### `GET /api/workspaces/:workspaceId/invitations` — auth, owner/admin

Open invitations: `200 { invitations: [{ id, email, role, expiresAt, createdAt }] }`. Tokens and hashes
are never returned.

### `POST /api/workspaces/:workspaceId/invitations` — auth, owner/admin

Body `{ email, role?: "admin" | "member" (default member) }`. Re-inviting an address revokes its
previous open invitation. Existing member → `409 already_member`. `201 { invitation: { id,
workspaceId, email, role, expiresAt, createdAt }, inviteUrl }`. `inviteUrl` (`<APP_URL>/invite/<token>`)
contains the only copy of the token and is returned once; it expires after 7 days.

### `DELETE /api/workspaces/:workspaceId/invitations/:invitationId` — auth, owner/admin

`200 { revoked: true }`. An invitation of another workspace → `404`; an accepted one → `409`.

### `POST /api/invitations/preview`

No sign-in needed. Body `{ token }` (sent in the body so tokens stay out of access logs).
`200 { invitation: { workspaceName, email, role, status: "pending"|"expired"|"accepted"|"revoked",
expiresAt, invitedByName } }`; unknown or malformed token → `404`.

### `POST /api/invitations/accept` — auth

Body `{ token }` (from a link) **or** `{ invitationId }` (from `/api/me/invitations`). Requires the
caller's confirmed email to match the invitation. Joins with the invited role, makes the workspace
active. `200 { workspace: Membership }`. Repeating the call as the same user is idempotent; anyone else
→ `409 invitation_used` / `403`; expired → `409 invitation_expired`; revoked → `409
invitation_revoked`.

### `POST /api/onboarding/cv` — auth

Body `{ "action": "skip" }` (the only action until CV upload ships in M4). Requires a workspace
(`409 workspace_required`). `200 { onboarding: { cvStatus, completedAt }, needsOnboarding: false }`.

### Any other `/api/*`

`404` with error code `NOT_FOUND`.

## Conventions for new routes

- Add the handler to `createRoutes` (`apps/web/src/lib/server/routes.ts`) and bind it in `route.ts`;
  it is wrapped by `createApiRoute` (envelope, request id, cookies, same-origin check).
- Get identity with `requireUser`; call `requireMembership(sql, actor, workspaceId, roles?)` before any
  workspace-scoped work; run queries through `withUserContext` so RLS applies.
- Read bodies with `readJson(request, schema)`.
- Validate input with zod and throw the `ZodError` (or a `ValidationError`); the wrapper converts it.
- Throw typed `AppError`s for expected failures; never return ad-hoc error JSON.
- Keep business logic in packages/services, not in `route.ts`.
- Document every new endpoint here in the same change.
