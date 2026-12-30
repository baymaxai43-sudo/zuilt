# ZUILT API

Base path: `/api`. All responses are JSON with `cache-control: no-store` and an `x-request-id` header.

## Where the API runs

Since 2026-12-27 the data API is served by the **backend service on Rumpty** (`packages/api`, run by
`apps/worker`), at the base URL the web app knows as `NEXT_PUBLIC_API_URL` (for example
`https://api.example.com/api/me`). Paths, methods, bodies and envelopes are unchanged from M1–M8.

The **web app** (Vercel) serves only the routes that manage cookies on its own origin:
`POST /api/auth/register`, `POST /api/auth/login`, `POST /api/auth/logout`,
`POST /api/session/active-workspace`, `GET /auth/callback`, `GET /auth/confirm` and
`GET /api/health/live`. Any other `/api/*` path on the web origin answers `404 NOT_FOUND`.

### Calling the backend API

- **Authentication:** `Authorization: Bearer <Supabase access token>` (the signed-in session's
  `access_token`). The API verifies it with Supabase Auth (`auth.getUser(token)`) on every request;
  missing, malformed, expired or revoked → `401 UNAUTHENTICATED`. The API never reads or sets cookies.
- **CORS:** browser calls are accepted only from origins listed in `CORS_ALLOWED_ORIGINS` (exact
  match). Preflight `OPTIONS` from an allowed origin → `204` with
  `Access-Control-Allow-Methods: GET, POST, PUT, PATCH, DELETE, OPTIONS`,
  `Access-Control-Allow-Headers: authorization, content-type, x-request-id, x-zuilt-workspace`,
  `Access-Control-Max-Age: 600`; from any other origin → `403` without CORS headers. Responses to an
  allowed origin carry `Access-Control-Allow-Origin: <origin>` and
  `Access-Control-Expose-Headers: x-request-id, x-zuilt-active-workspace`. Credentials are never
  allowed. Server-to-server calls (no `Origin`) are not subject to CORS.
- **Active workspace:** send the web app's preference as `x-zuilt-workspace: <workspaceId>` (only used
  by `GET /api/me` and `GET /api/workspaces` to pick `activeWorkspaceId`; honoured only for a current
  membership). Routes that change it (create, switch, accept, leave, delete) answer
  `x-zuilt-active-workspace: <workspaceId>` (empty value = cleared) instead of setting a cookie.
- Unknown path → `404 NOT_FOUND`; known path with another method → `405 METHOD_NOT_ALLOWED` and an
  `Allow` header. Bodies over 1 MB → `413`.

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

### `GET /health` and `GET /api/health` (backend)

Liveness plus database readiness, same report at both paths (Rumpty's health check uses `/health`).
No authentication.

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
    "service": "zuilt-api",
    "version": "0.1.0",
    "milestone": "M10",
    "environment": "development",
    "time": "2026-12-25T13:52:00.000Z",
    "uptimeSeconds": 6,
    "checks": { "app": { "status": "up" }, "database": { "status": "not_configured" } },
    "integrations": { "gmail": { "configured": false } },
    "configuration": {
      "database": false,
      "supabase": false,
      "supabaseServiceRole": false,
      "ai": false,
      "portfolioFetch": false,
      "opportunitySearch": false,
      "corsOrigins": false,
      "gmail": false
    }
  },
  "requestId": "req_..."
}
```

`integrations.gmail.configured` (M10) is reported in **every** environment, production included: `true`
only when `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_OAUTH_REDIRECT_URI` and `ENCRYPTION_KEY`
are all set and valid. It is a boolean; no value, host or name of a variable is ever returned.
`configuration` (booleans only, never values) is omitted when `APP_ENV=production`. `migration` is the
latest version in `supabase_migrations.schema_migrations`, or `null` when unreadable.

### `GET /api/health/live` (backend and web)

Liveness only; never touches the database. Always `200 { "ok": true, "data": { "status": "up" } }`
while the process serves requests.

## Authentication and conventions (M2)

- **Session:** Supabase Auth cookies (`sb-<project>-auth-token*`, `SameSite=Lax`) on the web origin,
  set by `/api/auth/login`, `/api/auth/register` (when no email confirmation is needed) and the
  email-link handlers. Backend routes marked **auth** answer `401 UNAUTHENTICATED` without a valid
  bearer token (the session's access token).
- **Writes** (`POST`/`PUT`/`PATCH`/`DELETE`) from a browser must come from an allowed origin: on the
  backend `Origin` must be in `CORS_ALLOWED_ORIGINS`; on the web app's own routes `Origin` must be the
  app origin or `APP_URL`; without `Origin`, `Sec-Fetch-Site` must not be `cross-site`. Else
  `403 FORBIDDEN`. Bodies must be `application/json`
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

### `POST /api/auth/register` (web)

Body `{ email, password (8–72 chars), displayName? (1–80), next? }`. `201`:
`{ status: "signed_in" | "confirmation_required", next }`. With email confirmation on (Supabase
default) no session is created and Supabase emails a link to `/auth/callback?next=<next>`. The answer
is the same whether or not the address already has an account.

### `POST /api/auth/login` (web)

Body `{ email, password, next? }`. `200 { user: { id, email }, next }` and session cookies. `next` is a
sanitised same-site path (default `/app`). Wrong credentials → `401` (`invalid_credentials`);
unconfirmed email → `403`.

### `POST /api/auth/logout` (web)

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
active (`x-zuilt-active-workspace`; the web app stores it in its httpOnly cookie).
`201 { workspace: Membership }`.

### `GET /api/workspaces/:workspaceId` — auth, member

`200 { workspace: Membership, details: { createdAt, updatedAt }, permissions }` — `workspace` is the
caller's membership (unchanged from M2); `details` and `permissions` were added in M3 (additive).
`permissions` = `{ canEditSettings, canInvite, canManageMembers, canManageOwners,
canTransferOwnership, canDeleteWorkspace }` for the caller's role (informational; every action is
re-checked server-side).

### `POST /api/workspaces/active` — auth, member

Switch the active workspace. Body `{ workspaceId }`. Membership is checked first; a non-member or
unknown id → `404` and the preference is not changed. `200 { workspace: Membership,
activeWorkspaceId }` and `x-zuilt-active-workspace: <workspaceId>` (the web app stores it in its
httpOnly `zuilt_active_workspace` cookie).

### `PATCH /api/workspaces/:workspaceId` — auth, owner/admin

Rename. Body `{ name }` (whitespace collapsed, 1–80 chars). The slug does not change.
`200 { workspace: Membership, details: { id, name, slug, createdAt, updatedAt } }`. Member → `403`;
non-member → `404`. Audited as `workspace.renamed`.

### `DELETE /api/workspaces/:workspaceId` — auth, owner

Body `{ confirmName }`, which must equal the current name exactly (else `400
workspace_name_mismatch`). Deletes the workspace with its memberships and invitations for everyone.
`200 { deleted: true, activeWorkspaceId }` — the active workspace moves to the caller's next workspace
or is cleared (`null`), reported in `x-zuilt-active-workspace`. Admin/member → `403`. Audited as `workspace.deleted`.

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
workspace). `200 { left: true, activeWorkspaceId }` — the active workspace moves to the next
workspace or is cleared (`x-zuilt-active-workspace`). Audited as `workspace.member_left`.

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

Body `{ "action": "skip" }` or (M4) `{ "action": "uploaded" }`. `uploaded` is accepted only when the
caller has at least one uploaded, verified CV version (else `409 cv_not_uploaded`). Requires a
workspace (`409 workspace_required`). `200 { onboarding: { cvStatus, completedAt }, needsOnboarding:
false }`.

## Professional identity, CV library and portfolio (M4)

All routes below are **auth + member** of `:workspaceId` (non-member, unknown or malformed id →
`404`). Roles beyond "member" are noted. Writes follow the conventions above (same-origin, JSON ≤ 16
KB, strict bodies). M4 adds `details.reason` values: `cv_not_found`, `cv_version_not_found`,
`fact_not_found`, `portfolio_source_not_found`, `portfolio_project_not_found` (404);
`upload_not_pending`, `upload_expired`, `upload_missing`, `version_not_ready`,
`extraction_in_progress`, `fact_already_reviewed`, `portfolio_source_exists`,
`portfolio_fetch_in_progress`, `portfolio_project_duplicate`, `limit_reached`, `cv_not_uploaded`
(409); `invalid_fact`, `invalid_cv`, `invalid_upload`, `invalid_file` (+ `detail`:
`file_type_mismatch` / `file_corrupt` / `file_empty` / `file_too_large`), `invalid_portfolio_url` (+
`detail`, e.g. `ip_literal_not_allowed`, `port_not_allowed`, `host_not_allowed`,
`scheme_not_allowed`) (400); `extraction_failed`, `portfolio_fetch_failed` (502, `detail` = stable
cause such as `ai_timeout`, `model_output_invalid`, `blocked_by_robots`, `redirect_not_allowed`);
`extraction_not_configured`, `portfolio_fetch_not_configured`, `storage_not_configured` (503 — the
deployment lacks `GEMINI_API_KEY`, `FIRECRAWL_API_KEY` or Supabase; nothing is changed or guessed).

**Types.** `Capabilities = { cvStorage, cvExtraction, portfolioFetch }` (booleans).
`Fact = { id, category, value, label, source: "user"|"cv"|"portfolio", sourceLabel,
sourceCvVersionId, sourcePortfolioSourceId, scope: "professional_identity"|"workspace"|"campaign",
campaignId (M5; set only for campaign-scoped facts, which never appear in profile responses),
verificationStatus: "user_provided"|"ai_extracted_unverified"|"user_verified", confidence (AI only,
0–1), evidence (verbatim quote, AI only), originalValue (value before a user correction), rejected,
reviewedAt, createdAt, updatedAt }`. Categories and value shapes: `name {fullName}`, `headline
{text}`, `summary {text}`, `contact {kind: email|phone|location|other, value}`, `link {kind:
github|linkedin|portfolio|website|other, url}`, `skill {name, level?}`, `experience {title,
organization, location?, startDate?, endDate?, current?, description?}`, `education {institution,
qualification?, field?, startDate?, endDate?}`, `certification {name, issuer?, date?}`, `project
{name, description?, url?, technologies?[]}`, `achievement {text}`, `language {name, proficiency?}`,
`experience_level {level: student|entry|junior|mid|senior|lead|executive}`, `career_preference
{text}`, `employment_preference {kind: employment_type|work_mode|location|salary|availability|other,
value}` (unknown keys → `400`). `CvVersion = { id, cvId, versionNumber, originalFilename, mimeType,
sizeBytes, uploadStatus: pending_upload|uploaded|rejected, uploadError, extractionStatus:
not_started|text_extracted|text_failed|processing|succeeded|failed, extractionError,
extractedTextChars, extractedFactCount, extractionModel, extractedAt, uploadedAt, createdAt, isCurrent
}`. `Cv = { id, title, description, targetRoles[], createdBy, createdAt, updatedAt, currentVersion,
versions[] (newest first), canDelete }`.

### `GET /api/workspaces/:workspaceId/profile`

`200 { profile: { workspaceId, identityId, facts: Fact[] (user-provided + user-verified),
pending: Fact[] (AI suggestions awaiting review) }, portfolio: PortfolioSource[], capabilities,
permissions: { canAuthorizeReuse } }`. Rejected suggestions are not returned.

### `POST /api/workspaces/:workspaceId/profile/facts`

Body `{ category, value }`. Stored as `user_provided`. `201 { fact }`. Limit 1000 facts per workspace.

### `PATCH /api/workspaces/:workspaceId/profile/facts/:factId` · `DELETE …`

PATCH body `{ value }` (validated for the fact's category). Correcting an AI fact makes it
`user_verified` and keeps the extracted value in `originalValue`. `200 { fact }`. DELETE →
`200 { deleted: true }`. A rejected suggestion cannot be edited (`409 fact_already_reviewed`).

### `POST /api/workspaces/:workspaceId/profile/facts/:factId/review`

Body `{ decision: "accept"|"reject" }`, only for unreviewed AI suggestions (else `409
fact_already_reviewed`). Accept → `user_verified`; reject → kept for traceability, hidden, and never
suggested again. `200 { fact }`.

### `GET /api/workspaces/:workspaceId/cvs`

`200 { cvs: Cv[], capabilities }` (newest first).

### `POST /api/workspaces/:workspaceId/cvs/uploads`

Start an upload. Body `{ fileName (.pdf|.docx, must match mimeType), mimeType:
"application/pdf"|"application/vnd.openxmlformats-officedocument.wordprocessingml.document",
sizeBytes (1 – 10 485 760), title }` for a new CV, or `{ fileName, mimeType, sizeBytes, cvId }` for
a new version of an existing CV. `201 { cvId, versionId, versionNumber, upload: { signedUrl, path,
expiresAt, method: "PUT", headers: { content-type, x-upsert: "false" } } }`. The browser then `PUT`s
the raw file to `signedUrl` (Supabase Storage, private bucket `cv-files`, path
`<workspace>/<cv>/<version>.<ext>` chosen by the server). The pending version expires after 30
minutes. Limits: 100 CVs per workspace, 50 versions per CV.

### `POST /api/workspaces/:workspaceId/cvs/:cvId/versions/:versionId/complete`

Body `{}`. The server downloads the stored object and verifies its real size, magic bytes and (DOCX)
package structure, then extracts the text deterministically. `200 { cv, textExtracted, capabilities
}`. A file that fails verification → `400 invalid_file` (version `rejected`, object deleted); nothing
uploaded yet → `409 upload_missing` (state unchanged); expired → `409 upload_expired`.

### `POST /api/workspaces/:workspaceId/cvs/:cvId/versions/:versionId/extract`

Body `{}`. Structures the version's text into facts through Gemini (structured output). Every value
must be found in the document text (grounding) and carry a verbatim evidence quote; the rest is
dropped. Results are stored atomically as `ai_extracted_unverified` suggestions; earlier unreviewed
suggestions from this version are replaced, reviewed facts are untouched. `200 { cv, factCount }`.
Not configured → `503 extraction_not_configured` (no state change); model/storage failure → `502
extraction_failed` with the version marked `failed` and existing facts unchanged; a run in progress →
`409 extraction_in_progress`. Re-runs text extraction first when it never ran or failed.

### `POST /api/workspaces/:workspaceId/cvs/:cvId/versions/:versionId/use`

One-flow chat (2026-12-29). Body `{}`. Uses an uploaded version straight away: reads it (as
`extract`) when reading is configured and it has not been read yet, then accepts every unreviewed,
non-rejected fact from this version into the profile through the audited review function (no
review step). Reading problems do not fail the call. `200 { cv, extraction:
"done" | "already_done" | "not_configured" | "failed", reason: string | null, accepted }` — `reason`
is the failure slug (e.g. `text_empty`) when `extraction` is `failed`. Version not uploaded yet →
`409 version_not_ready`.

### `GET /api/workspaces/:workspaceId/cvs/:cvId/versions/:versionId/download`

`200 { url, expiresInSeconds: 60 }` — a short-lived signed URL (`download=<original name>`).

### `GET | PATCH | DELETE /api/workspaces/:workspaceId/cvs/:cvId`

GET `200 { cv }`. PATCH body `{ title?, description? ("" clears), targetRoles? (≤ 10 × ≤ 80 chars) }`
→ `200 { cv }`. DELETE (**owner/admin, or the member who created the CV**, else `403`) removes the CV
and all versions, then their stored files: `200 { deleted: true, filesRemoved }` (`false` when file
removal failed; the records are gone and the orphaned objects are unreachable). Unreviewed
suggestions from the CV are removed; accepted or corrected facts stay with their source label.

### `GET | POST /api/workspaces/:workspaceId/portfolio/sources`

GET `200 { sources: PortfolioSource[], capabilities }`, where `PortfolioSource = { id, url, host,
status: added|fetching|fetched|extracted|failed|blocked, lastError, finalUrl, hasContent, fetchedAt,
extractedAt, reuseAuthorized, reuseAuthorizedAt, createdAt, canDelete, projects: PortfolioProject[]
}` and `PortfolioProject = { id, sourceId, name, description, url, technologies[], role, evidence,
confidence, status: suggested|confirmed, duplicateOf, reviewedAt, createdAt }`. POST body `{ url }`
(scheme optional → https). The URL is validated statically (http/https only, no credentials, default
ports only, no IP literals in any notation, no internal host names); `201 { source }`; duplicate →
`409 portfolio_source_exists`; 20 per workspace.

### `POST /api/workspaces/:workspaceId/portfolio/sources/:sourceId/fetch`

Body `{}`. DNS check (every address public), robots.txt check, fetch through Firecrawl, final-URL
re-check, then (if Gemini is configured) extraction into **suggested** projects and unverified facts.
`200 { source, extracted, suggestions }` (`extracted: false` when only the page was stored because AI
is not configured). Not configured → `503 portfolio_fetch_not_configured` (no state change); fetch
refused/failed → `502 portfolio_fetch_failed` (source `failed`/`blocked` with `lastError`).

### `POST /api/workspaces/:workspaceId/portfolio/sources/:sourceId/reuse` — owner/admin

Body `{ authorized: boolean }`. Records consent to reuse this source's confirmed information across
campaigns (spec §7). `200 { reuseAuthorized }`; members → `403`.

### `DELETE /api/workspaces/:workspaceId/portfolio/sources/:sourceId`

Owner/admin or the member who added it (else `403`). Unconfirmed suggestions from it are removed.

### `POST /api/workspaces/:workspaceId/portfolio/projects/:projectId/review`

Body `{ decision: "confirm"|"reject", edits?: { name?, description?, url?, role?, technologies? } }`.
Only suggestions can be reviewed; a confirmed name that already exists → `409
portfolio_project_duplicate`. `200 { reviewed: true }`.

## Campaigns (M5)

All routes below are **auth + member** of `:workspaceId` (non-member, unknown or malformed id →
`404`; a campaign or entry of another workspace or campaign → `404`). Writes follow the conventions
above. New `details.reason` values: `campaign_not_found`, `campaign_context_not_found` (404);
`automation_forbidden` (403); `campaign_name_taken`, `campaign_archived`, `campaign_active`,
`invalid_transition`, `cv_not_ready`, `fact_exists` (409, plus M4's `limit_reached`); `invalid_campaign`,
`invalid_campaign_cvs`, `invalid_context`, `invalid_automation` (400). Limits: 100 campaigns per
workspace, 5 CVs, 200 context entries and 200 facts per campaign.

**Permissions.** All members: view, create, edit target/preferences/settings, choose CVs, manage
context and campaign facts, promote a campaign fact, pause, resume, set automation back to
`approval_required`. Owner, admin or the campaign's creator: archive, restore, delete. **Owner or
admin only: set automation to `limited` or `full`.** An archived campaign is read-only (`409
campaign_archived`) until restored. Delete requires the campaign not to be active (`409
campaign_active`) and the exact name.

**Types.** `Campaign = { id, name, targetRole, targetIndustry, targetLocation, workArrangements:
("remote"|"hybrid"|"onsite")[], employmentTypes: ("full_time"|"part_time"|"contract"|"freelance"|
"internship"|"temporary")[], experienceLevel: student|entry|junior|mid|senior|lead|executive|null,
salary: { min, max, currency (ISO 4217), period: year|month|week|day|hour } | null, targetCompanies[],
excludedCompanies[], excludedIndustries[], requiredSkills[], preferredSkills[], instructions, status:
active|paused|archived, statusChangedAt, archivedAt, executionSettings: { discoveryFrequency:
manual|daily|weekly }, automation: { mode: approval_required|limited|full, dailyCap,
allowedActions: (send_email|submit_application|send_message|send_followup)[], allowedDestinations:
host[], setBy, setAt }, createdBy, createdAt, updatedAt, cvs: CampaignCv[], primaryCv: CampaignCv |
null, progress: { opportunitiesDiscovered: number, applicationsPrepared: null, lastExecutionAt: string |
null } (M8: real count of stored opportunities and the latest discovery run's time; applications are
not tracked until M9 — null, never a fabricated 0), counts: { context, facts }, permissions: {
canEdit, canPause, canResume, canArchive, canRestore, canDelete, canSetAutomation,
deleteBlockedReason: "campaign_active"|null } }`. `CampaignCv = { cvId, title, isPrimary,
currentVersion: { id, versionNumber, originalFilename } | null }` (campaigns use each CV's newest
uploaded version). `ContextEntry = { id, campaignId, kind: note|preference|constraint, body, source:
user|agent, verificationStatus: user_provided|ai_inferred_unverified|user_verified, confidence,
evidence (M6: quote from the user's own words, agent entries only), scope: "campaign", reviewAfter,
createdBy, createdAt, updatedAt }`.

### `GET | POST /api/workspaces/:workspaceId/campaigns`

GET `?filter=current|archived|all` (default `current` = active + paused) → `200 { campaigns:
Campaign[], permissions: { canEnableAutomation } }` (active first, then paused, newest first). POST
body `{ name (1–120), targetRole (1–120), targetIndustry?, targetLocation?, workArrangements?,
employmentTypes?, experienceLevel?, salary? ({ min?, max?, currency, period }, at least one amount,
min ≤ max), targetCompanies?, excludedCompanies? (no overlap with targets), excludedIndustries?,
requiredSkills?, preferredSkills? (≤ 50 items each, trimmed, de-duplicated case-insensitively),
instructions? (≤ 4000), discoveryFrequency?, automation? }` → `201 { campaign }` (status `active`).
`automation` as in `PUT …/automation`; a non-default mode from a member → `403
automation_forbidden` and nothing is created. Same name (case-insensitive) in the workspace → `409
campaign_name_taken`.

### `GET | PATCH | DELETE /api/workspaces/:workspaceId/campaigns/:campaignId`

GET `200 { campaign, context: ContextEntry[], facts: Fact[] (this campaign's scope only), available:
{ identityFacts: Fact[], portfolioProjects: PortfolioProject[] } }` — `available` is what the campaign
may draw on from the professional identity: user-provided/user-verified facts only (never unverified
suggestions), portfolio-sourced facts and confirmed projects only from sources with reuse authorised.
PATCH: any subset of the POST fields except `automation` (`""` clears optional text, `salary: null`
clears the salary) → `200 { campaign }`; changes are audited with the changed field names. DELETE
body `{ confirmName }` → `200 { deleted: true }`; context, campaign facts and CV selection go with
it, CVs stay in the library.

### `POST /api/workspaces/:workspaceId/campaigns/:campaignId/status`

Body `{ action: "pause"|"resume"|"archive"|"restore" }`. Transitions: active→paused (pause),
paused→active (resume), active|paused→archived (archive, owner/admin/creator), archived→paused
(restore, owner/admin/creator). Others → `409 invalid_transition` (or `campaign_archived`). `200 {
campaign }`.

### `PUT /api/workspaces/:workspaceId/campaigns/:campaignId/automation`

Body `{ mode: "approval_required"|"limited"|"full", dailyCap? (1–100, required for limited),
allowedActions? (≥ 1 required for limited), allowedDestinations? (host names such as
`greenhouse.io`; scheme/path stripped; subdomains included; empty = any destination) }`. Values other
than `mode` are ignored unless `mode` is `limited`. `limited`/`full` → owner/admin only (`403`).
Records `setBy`/`setAt` and writes `campaign.automation_changed` (from, to, limits) when something
changed. `200 { campaign }`. **Recorded only in M5**: nothing sends or submits yet; M9/M10 must call
`campaignRequiresApproval` (`@zuilt/campaigns`) before every external action.

### `PUT /api/workspaces/:workspaceId/campaigns/:campaignId/cvs`

Body `{ cvIds: uuid[] (≤ 5, unique), primaryCvId: uuid | null (one of cvIds; null only when empty) }`
replaces the selection atomically. CVs must belong to the workspace (`404 cv_not_found`) and have an
uploaded version (`409 cv_not_ready`). When a selected primary CV is deleted from the library, the
oldest remaining selected CV becomes primary. `200 { campaign }`.

### `POST /api/workspaces/:workspaceId/campaigns/:campaignId/context` · `PATCH | DELETE …/context/:entryId`

POST body `{ kind, body (1–4000), reviewAfter? (YYYY-MM-DD) }` → `201 { entry }`. PATCH body any of `{
kind, body, reviewAfter (null clears) }` → `200 { entry }`. DELETE → `200 { deleted: true }`.

### `POST /api/workspaces/:workspaceId/campaigns/:campaignId/facts` · `PATCH | DELETE …/facts/:factId`

Campaign-scoped facts, same body shapes as the profile fact routes (`{ category, value }` /
`{ value }`); stored as `user_provided`, `scope: "campaign"`. They never appear in `/profile`, are not
visible to other campaigns, and profile fact routes answer `404` for them.

### `POST /api/workspaces/:workspaceId/campaigns/:campaignId/facts/:factId/promote`

Body `{}`. Explicitly copies the fact's value into the professional identity as a new user-provided
fact (the campaign fact stays). `200 { profileFactId }`; an identical identity fact → `409
fact_exists`. Never happens automatically.

### `POST /api/workspaces/:workspaceId/campaigns/:campaignId/context/:entryId/confirm` (M6)

Body `{}`. Confirms an assistant suggestion (`verificationStatus: ai_inferred_unverified`) as-is →
`200 { entry }` with `user_verified`. Anything else → `409 context_not_unverified`. Any member.

## Central agent (M6)

All routes are **auth + member** of `:workspaceId`. A conversation is visible only to the member who
started it: anyone else (including other members) gets `404 conversation_not_found`. New
`details.reason` values: `conversation_not_found`, `clarification_not_found` (404);
`clarification_closed`, `agent_busy` (409, plus `campaign_archived`, `limit_reached`, `cv_not_ready`);
`invalid_conversation`, `invalid_message`, `invalid_clarification`, `invalid_answer`,
`invalid_proposal` (400); `rate_limited`, `workspace_rate_limited` (**429 `RATE_LIMITED`**). Limits:
200 conversations per member per workspace, 2000 messages per conversation, messages ≤4000 chars,
answers ≤2000 chars. AI rate limits: 6 turns/minute and 100/24 h per user per workspace, 500/24 h
per workspace, one turn at a time per conversation (only turns that call the AI count).

**Types.** `Conversation = { id, workspaceId, title, campaign: { id, name, status } | null,
messageCount, lastMessageAt, createdAt }`. `Message = { id, role: user|assistant, kind:
text|reply|notice, content, generatedBy: user|ai|rules|system, payload, createdAt }` — `payload` may
hold `assessment`, `objective`, `intent`, `aiNotedGaps`, `references: {type, id}[]`, `toolsUsed`,
`proposalIds`, `droppedSuggestions`, `failure`, `aiConfigured`. `Clarification = { id, key, label,
question, reason, answerType: text|choice, options: {value, label}[], saveTarget:
campaign_context|campaign_cv|profile_fact, savesTo (plain words), blocking, generatedBy: rules|ai,
status: open|answered|dismissed, answer, askedInMessageId, answeredAt, createdAt }`. `Suggestion = {
id, target: campaign_context|profile_fact, text, evidence, confidence, status:
unverified|confirmed|rejected|removed, messageId }`. `Requirement = { key, label, status:
satisfied|missing|contradictory, blocking, detail }`. `ConversationDetail = { conversation,
messages, clarifications, suggestions, executions, assessment: { requirements, blocked }, aiConfigured }`.

### `GET /api/workspaces/:workspaceId/agent/executions` (M7)

The signed-in member's own orchestration runs in this workspace, newest first (at most 50). Other
members' activity is never returned (RLS); non-members get `404 workspace_not_found`.
`200 { executions: AgentExecution[] }` with
`AgentExecution = { id, objective, status: queued|running|completed|partially_completed|failed|cancelled,
conversationId, campaign: { id, name } | null, createdAt, startedAt, completedAt, steps: Step[] }` and
`Step = { id, specialist, status: queued|running|completed|unavailable|failed|cancelled, summary,
output, errorReason, attempts, startedAt, finishedAt }`. `unavailable` means the specialist's
capability arrives in a later milestone and nothing ran; `output` is the specialist's structured
result (counts, ids, statuses), never internal reasoning. `ConversationDetail` (all conversation
routes) also carries `executions` for that conversation, and each assistant reply's
`payload.orchestration = { executionId, steps: [{ specialist, status }] }` is the plan as recorded.

### `GET /api/workspaces/:workspaceId/agent/status`

`200 { aiConfigured, rateLimits: { perUserPerMinute, perUserPerDay, perWorkspacePerDay } }`.

### `GET | POST /api/workspaces/:workspaceId/agent/conversations`

GET (`?campaignId=`, `?limit=1..200` optional; newest first) → `200 { conversations, aiConfigured }` (the caller's own; each conversation carries `running: boolean`, true while a reply is being written — the sidebar's recent-chats dot). POST body
`{ campaignId?: uuid | null, title? }` → `201 { conversation }` (archived campaign → `409`).

### `GET | PATCH | DELETE /api/workspaces/:workspaceId/agent/conversations/:conversationId`

GET → `200 ConversationDetail`. PATCH `{ title }` → `200 { conversation }`. DELETE → `200 { deleted:
true }` (messages go; answered questions stay so the scope remembers them).

### `POST /api/workspaces/:workspaceId/agent/conversations/:conversationId/messages`

Body `{ content }` → `201 { outcome, ...ConversationDetail }`. `outcome.status`: `replied` (AI reply
stored), `not_configured` (no AI key: the message and a rules notice are stored, rule questions
asked), `failed` (`reason` such as `ai_timeout`, `ai_bad_output`; an honest notice is stored).
`429` when rate limited (nothing stored), `409 agent_busy`, `409 campaign_archived`.

### `POST …/conversations/:conversationId/clarifications/:clarificationId/answer` · `…/dismiss`

Answer body `{ answer }` (for `choice`, one of the option values) → `200 { saved: { target, recordId
}, ...ConversationDetail }`. Saved at the conversation's scope as user-provided data:
`campaign_context` → a context entry "`<label>: <answer>`"; `campaign_cv` → the CV is added to the
campaign and made primary; `profile_fact` → a profile fact (`name`, `headline` or
`career_preference`). Only the conversation's owner can answer. Dismiss body `{}` → `200
ConversationDetail` (the question is not asked again in this conversation). Unverified profile
suggestions from workspace chats are reviewed with the existing
`POST …/profile/facts/:factId/review`.

### Personal assistant (agent PA, `20261230100000`)

All routes **auth + member**; memories, actions and running turns belong to the member who owns
them (anyone else: `404`). `ConversationDetail` also carries `actions: Action[]` (proposals and
results in this conversation), `memories: Memory[]` (saved from this conversation, still present)
and `running` (a reply is being written right now). Assistant replies' `payload` may hold
`toolsUsed`, `actionIds`, `memoryIds`, `removedClaims: { text, unsupported[] }[]`, `stopped`.

`Memory = { id, kind: preference|fact|goal|constraint, body, evidence, source: chat|settings,
conversationId, createdAt }`. `Action = { id, conversationId, tool, label, summary, details[],
status: proposed|confirmed|succeeded|failed|cancelled|expired, authorization:
user_confirmed|autopilot|null, automationMode, campaignId, applicationId, outcome, link,
errorReason, createdAt, expiresAt }`. `Briefing = { generatedAt, scope, pendingApprovals[],
followUps[], draftsToFinish[], readyToApply[], campaigns[], cvCount, nextSteps: { label, prompt }[] }`.

New reasons: `memory_not_found`, `action_not_found` (404); `action_closed`, `action_expired` (409);
`invalid_memory`, `invalid_action`, `invalid_summary` (`VALIDATION_ERROR`); `action_rate_limited`
(429). Limits: 200 memories per member per workspace (`limit_reached`); 20 proposed actions per member
per hour, 100 per workspace per day, 10 open per conversation; proposals expire after 24 h.

#### `POST …/agent/conversations/:conversationId/messages/stream`

Body `{ content }`. Rate limits, validation, `agent_busy`, `campaign_archived` answer the normal JSON
envelope **before** streaming. Otherwise `200 text/event-stream` with events (each `data:` is JSON):
`start { conversationId, userMessageId }`, `status { text }` (one short line saying what the assistant is doing; sent right after `start` and before each lookup — the chat shows only the latest until text arrives), `delta { text }`, `tool { name, label, status:
running|done|failed }`, `action { action }`, `memory { memory }`, `done { outcome, messageId, content,
removedClaims }` (`content` is the grounded reply and replaces the streamed text), `error { code,
message }`. Closing the connection does **not** stop the turn: it finishes and is saved, and a reopened thread shows it (`running` on the conversation). Only the cancel route stops it; what was written is stored and marked stopped.
`POST …/messages` (M6) runs the same turn and answers `201 { outcome, ...ConversationDetail }`.

#### `POST …/agent/conversations/:conversationId/cancel`

Body `{}` → `200 { cancelled: boolean }`: aborts the caller's running turn in this conversation (per
API process).

#### `GET /api/workspaces/:workspaceId/agent/briefing?campaignId=`

`200 { briefing }` — what needs the member: approvals waiting, follow-ups due, approved but not yet
sent, drafts to finish, campaigns with automation, suggested next steps.

#### `GET | POST | DELETE /api/workspaces/:workspaceId/agent/memories` · `DELETE …/memories/:memoryId`

GET → `200 { memories }` (the caller's own). POST `{ kind?, body }` → `201 { memory }` (source
`settings`; a body already remembered, ignoring case, returns the existing memory). DELETE (all) → `200 { deleted: number }`. DELETE one →
`200 { deleted: true }`.

#### `POST /api/workspaces/:workspaceId/agent/actions/:actionId/confirm` · `…/cancel`

Body `{}` → `200 { action }`. Confirm runs the proposed action as the member (status `succeeded` with
`outcome`/`link`, or `failed` with `errorReason`); `409 action_closed` / `action_expired` when it was
already handled or has expired. Cancel marks it `cancelled`.

## Opportunities (M8)

Verified session, membership first (non-members `404 workspace_not_found`), unknown campaign
`404 campaign_not_found`, unknown opportunity `404 opportunity_not_found`. Writes are same-origin only
(cross-site `403`) with strict bodies.

**Types.** `Opportunity = { id, campaignId, title, company | null, companyKey | null, description |
null, location | null, workArrangement | null, employmentType | null, salaryText | null,
requiredSkills[], deadline | null, applicationUrl, sourceUrl, sourceHost, sourceProvider, retrievedVia:
search_result|listing_page, verification: verified|unverified, verificationNote | null, fetchedAt,
discoveredAt, lastSeenAt, seenCount, sources: [{ url, provider, fetchedAt }], status:
new|shortlisted|dismissed, match: { score (0–100), method: "rules", explanation, matchedAt } | null }`.
Fields the source did not state are `null`, never guessed. `explanation = { method: "rules", label:
"Rule-based estimate", score, recommendation: pursue|consider|skip, confidence: low|medium, summary,
matches[], satisfied[], missing[], weaknesses[], unknown[], basis: { primaryCv, verifiedFacts },
disclaimer }`. `DiscoveryRun = { id, campaignId, trigger: manual|agent, status:
queued|running|completed|failed|not_configured|cancelled, searchProvider, queries[], counts: {
resultsFound, new, duplicates, invalid, excluded }, invalidReasons: { [reason]: count }, errorReason,
createdAt, startedAt, finishedAt }`. `CompanyResearch = { companyKey, companyName, notes: [{ title,
url, snippet }], provider, researchedAt }` (search results with their URLs; unverified).

### `GET /api/workspaces/:workspaceId/campaigns/:campaignId/opportunities`

`?filter=active|dismissed|all` (default `active`; anything else falls back to `active`) →
`200 { opportunities: Opportunity[], latestRun: DiscoveryRun | null, research: CompanyResearch[] }`.
Shortlisted first, then by match score, then newest; at most 100.

### `POST /api/workspaces/:workspaceId/campaigns/:campaignId/opportunities/discover`

Body `{}` → `202 { run: DiscoveryRun }` (status `queued`; the worker runs it). `409
campaign_not_active`, `409 discovery_in_progress` (one open run per campaign), `429
discovery_rate_limited` (10 per member per workspace per 24 h) or `429
workspace_discovery_rate_limited` (30 per workspace per 24 h). Audited. Without a search key the run
ends `not_configured`.

### `POST /api/workspaces/:workspaceId/opportunities/:opportunityId/status`

Body `{ status: new|shortlisted|dismissed }` → `200 { opportunity: Opportunity }`. Audited.

## Applications and approvals (M9)

Routes in `packages/api/src/routes/application-routes.ts` (verified bearer token, membership first,
strict JSON bodies, same-origin writes; reasons in `@zuilt/applications` `errors.ts`). Approving
records authorisation only — **nothing is sent or submitted outside ZUILT in this version**.

### `GET /api/workspaces/:workspaceId/applications?filter=active|closed|all&campaignId=`

`{ applications: ApplicationSummary[] }` — stage, opportunity summary, CV label, latest version of
each draft kind, pending approval count. Waiting-for-approval first.

### `GET /api/workspaces/:workspaceId/approvals?filter=pending|all`

`{ approvals: ApprovalView[] }` with opportunity title, company and campaign name; `canDecide` says
whether the viewer may approve/reject/cancel (owners/admins any, members their own requests).

### `POST /api/workspaces/:workspaceId/campaigns/:campaignId/applications`

Body `{ opportunityId, cvId? }` → `201 { application }`. Defaults to the campaign's primary CV and
records its current version; a `new` opportunity becomes `shortlisted`. `409 application_exists`,
`409 campaign_archived`, `404 cv_not_found` (CV not selected for the campaign), `409 cv_not_ready`.

### `GET | PATCH /api/workspaces/:workspaceId/applications/:applicationId`

`GET` → `ApplicationDetail`: application, opportunity, campaign (with automation), latest draft of
each kind (content, body, `contentSha256`, grounding report), every version (no content), approvals,
history events, `approvalPreview` per action, `capabilities { aiConfigured, externalExecution:
false }`. `PATCH { notes }` saves tracking notes.

### `PUT /api/workspaces/:workspaceId/applications/:applicationId/cv`

`{ cvId }` — must be one of the campaign's CVs with a finished upload. Supersedes open approvals.

### `POST /api/workspaces/:workspaceId/applications/:applicationId/documents/generate`

Body `{ kind, instructions?, questions? (answers only, 1–10), channel?, recipientName? (messages
only) }` → `201 { document }`. One AI call through `@zuilt/ai`, recorded in `ai_usage_events`
(feature `application_document`); **rate limited** in SQL: `429 application_ai_rate_limited` (5 a
minute / 40 a day per member per workspace), `429 workspace_application_ai_rate_limited` (200 a
day), `409 application_ai_busy`. `503 ai_not_configured` (nothing written),
`409 profile_incomplete` (no provided/verified information in scope), `502 ungrounded_output` /
`ai_invalid_output` / `ai_failed` (nothing saved). Statements that fail grounding are removed and
listed in `document.grounding.removed`.

### `POST /api/workspaces/:workspaceId/applications/:applicationId/documents`

Body `{ kind, text }` → `201 { document }` — a person's own version (`user_edited`, warnings only).
Supersedes open approvals that cover this kind.

### `POST /api/workspaces/:workspaceId/applications/:applicationId/approvals`

Body `{ actionType: submit_application | send_email | send_message | send_followup, destination? }`
→ `201 { approval }`. Destination defaults to the listing's application link for submissions; emails
need an address the user typed (`422 invalid_destination`). Covers the latest cover letter and
answers (submission) or the outreach / follow-up message (`409 document_missing`). Ask first →
`status: pending`; Autopilot (limited/full, conditions in architecture §11g) → `status: approved`,
`authorizationKind: automation_*`. `409 approval_exists` while one is open for the same action.

### `POST /api/workspaces/:workspaceId/applications/:applicationId/stage`

Body `{ stage: applied | interviewing | offer | hired | not_selected | withdrawn, note? }`.
`409 invalid_stage_transition`. Applied/withdrawn cancel open approvals.

### `POST /api/workspaces/:workspaceId/approvals/:approvalId/decision` · `…/cancel`

`{ decision: approve | reject, note? }` → `{ approval }`; `403 forbidden` (member deciding someone
else's), `409 approval_closed`, `409 campaign_not_active` (approve only). `cancel` takes `{}` and
withdraws a pending or approved-not-executed approval.

## Integrations and follow-ups (M10)

Gmail only, **send-only** (scope `gmail.send`), one connection per member per workspace. No route
returns a token, an authorisation code or a state. Setup: [gmail-setup.md](gmail-setup.md).

### `GET /api/integrations/gmail/callback?state=…&code=…` (backend, no bearer)

Google's redirect target (`GOOGLE_OAUTH_REDIRECT_URI` must be this URL on the backend). The
single-use state (stored as sha256, 10 minute expiry, PKCE verifier encrypted) proves who started
the connection. Always answers `303` to `APP_URL/app/settings/integrations` with only
`?gmail=connected` or `?gmail=error&reason=not_configured | invalid_state | access_denied |
scope_missing | exchange_failed | server_error`; `cache-control: no-store`,
`referrer-policy: no-referrer`. Its URL is never logged.

### `GET /api/workspaces/:workspaceId/integrations` — auth, member

`200 { gmail: { provider: "gmail", configured, status: not_configured | not_connected | connected |
reconnect_required | disconnected, scopes, connectedAt, lastUsedAt, disconnectedAt } }` — the
caller's own connection only.

### `POST /api/workspaces/:workspaceId/integrations/gmail/connect` — auth, member

Body `{}` → `200 { authorizationUrl }` (Google consent: `gmail.send` only, offline access, PKCE S256,
`prompt=consent`). `503 gmail_not_configured`; `429 integration_rate_limited` (10 starts an hour per
member).

### `POST /api/workspaces/:workspaceId/integrations/gmail/disconnect` — auth, member

Body `{}` → `200 { gmail, revoke: revoked | failed | not_attempted }`. Revokes the refresh token at
Google, then deletes the encrypted credential; audited (`integration.disconnected`). Repeating it is
harmless.

### `POST /api/workspaces/:workspaceId/applications/:applicationId/follow-ups` — auth, member

Body `{ recipient (email), scheduledFor (ISO date-time with offset, now … 180 days), note? }` →
`201 { followUp }`. Uses the latest follow-up draft; it becomes a `send_followup` approval (pending,
or approved by Autopilot) and is sent at `scheduledFor` in the same Gmail thread as the first email.
`422 invalid_follow_up`, `409 document_missing`.

### `POST /api/workspaces/:workspaceId/follow-ups/:followUpId/cancel` — auth, member

Body `{}` → `{ followUp }` (`status: cancelled`). `409 follow_up_sending` once sending started,
`409 follow_up_closed` when already sent or cancelled, `404 follow_up_not_found`.

### Execution of approved emails (worker; visible on `GET …/applications/:applicationId`)

When an approval for `send_email`, `send_followup` or `submit_application` to an email address
becomes approved (by a person or Autopilot), a queue job `approval.execute` sends it from the
requester's Gmail **at most once**. The application detail now includes, per approval,
`execution: { status: queued | waiting_for_connection | sending | sent | failed | outcome_unknown |
skipped | cancelled, reason, scheduledFor, attempts, finishedAt, provider }`, the application's `followUps`, and
`capabilities.emailSending`. `outcome_unknown` means the send may have reached Gmail; it is never
retried automatically and the member is asked to check their Sent folder.

### `POST /api/session/active-workspace` (web)

Body `{ workspaceId: uuid | null }` → `200 { activeWorkspaceId }`. Stores (or clears) the httpOnly
`zuilt_active_workspace` preference cookie on the web origin after the backend reported a change in
`x-zuilt-active-workspace`. Same-origin only. It is only a preference: the backend re-checks
membership on every request.

### Any other `/api/*`

`404` with error code `NOT_FOUND` (backend: `405 METHOD_NOT_ALLOWED` + `Allow` for a known path with
another method).

## Conventions for new routes

- Add the handler to `createRoutes` (`packages/api/src/routes/routes.ts`, or a feature module such as
  `identity-routes.ts` / `campaign-routes.ts` / `agent-routes.ts` spread into it) and add its method +
  path to `API_ROUTES` in `packages/api/src/router.ts`; it is wrapped by `createApiRoute` (envelope,
  request id, active-workspace hint, allowed-origin check). Never add data routes to `apps/web`.
- Get identity with `requireUser`; call `requireMembership(sql, actor, workspaceId, roles?)` before any
  workspace-scoped work; run queries through `withUserContext` so RLS applies.
- Read bodies with `readJson(request, schema)`.
- Validate input with zod and throw the `ZodError` (or a `ValidationError`); the wrapper converts it.
- Throw typed `AppError`s for expected failures; never return ad-hoc error JSON.
- Keep business logic in packages/services, not in the route handlers.
- Document every new endpoint here in the same change.

## Changes on 2026-12-29 (one-flow chat, phase 1)

- `GET …/agent/conversations` takes `?limit=` and returns `running` per conversation.
- The stream sends `status { text }` events.
- `GET …/agent/conversations/:conversationId` reads messages and cards in parallel; if the rule
  checks cannot be computed the thread still answers `200` with an empty `assessment`
  (`{ requirements: [], blocked: false, questions: [] }`) and the failure is logged.
- No API routes were removed. The web pages for CV Library, Profile, Campaigns, Opportunities,
  Applications and Activity were removed; their API routes stay (the assistant's tools and the worker
  use the same services).
- Bearer tokens accepted by Supabase Auth are trusted for up to 60 s (cached by SHA-256 hash, never
  past the token's own expiry); refusals are never cached.

## Changes on 2026-12-30 (one-flow chat, phase 3: campaign = chat)

- No new routes. `PATCH` / `DELETE …/agent/conversations/:conversationId` are used again by the
  sidebar's ⋯ menu; `DELETE` now pauses the chat's active campaign before deleting the chat.
- The assistant stream's `action` events include chat-campaign actions (`create_campaign`,
  `update_campaign`, `run_campaign`, `set_campaign_status`) that arrive already `succeeded` with
  `authorization: "autopilot"`.
- `GET …/agent/conversations/:conversationId` → `conversation.campaign` is set once the chat's search
  exists. Background search reports appear as `notice` messages with `payload.report: true`.
- New error reasons: `409 conversation_has_campaign`, `409 campaign_already_linked`.

## Changes on 2026-12-30 (one-flow chat, phase 4: find and email)

- `GET /api/workspaces/:workspaceId/outreach-settings` (any member) →
  `{ settings: { dailyEmailCap, canEditCap } }`.
- `PATCH /api/workspaces/:workspaceId/outreach-settings` body `{ dailyEmailCap?: 1..100 }` (strict;
  owner only, else `403`; invalid → `400`) → the same shape. Audited `workspace.email_cap_changed`.
- Requesting an email approval (`POST …/applications/:id/approvals` with `send_email`, or an emailed
  `submit_application`) can now answer `409 recipient_already_contacted`,
  `409 company_already_contacted` or `429 daily_email_cap_reached`.
- Search-report notices in a campaign chat carry `payload.outreach` (status, Gmail connected, up to
  25 items: kind job/gig/business, company, address, status queued/awaiting_approval/drafted).
- Opportunities carry `targetKind`, `contactEmail`, `contactSourceUrl` where the API returns them.

## Changes on 2026-12-30 (one-flow chat, phase 5: Autopilot default)

- `GET`/`PATCH …/outreach-settings` → `settings` also has `manualApproval` and
  `canEditManualApproval`; `PATCH` accepts `{ manualApproval?: boolean }` (owner/admin, else `403`;
  audited `workspace.manual_approval_changed`).
- Campaign views include `manualApproval` (the workspace switch). New campaigns come back with
  `automation.mode: "full"` unless a mode is given in `POST …/campaigns`.
- Approvals asked while manual approval is on have `decisionReason: "workspace_manual_approval"`.
