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
| `UNAUTHENTICATED`     | 401  | Sign-in required (from M2)                      |
| `FORBIDDEN`           | 403  | Not allowed (from M2/M3)                        |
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
    "milestone": "M1",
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

### Any other `/api/*`

`404` with error code `NOT_FOUND`.

## Conventions for new routes

- Wrap every handler in `createApiRoute(serverLogger, handler)`.
- Validate input with zod and throw the `ZodError` (or a `ValidationError`); the wrapper converts it.
- Throw typed `AppError`s for expected failures; never return ad-hoc error JSON.
- Keep business logic in packages/services, not in `route.ts`.
- Document every new endpoint here in the same change.
