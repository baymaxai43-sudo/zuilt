# Gmail setup (M10)

ZUILT sends approved emails from each member's own Gmail account, **send-only** (scope
`https://www.googleapis.com/auth/gmail.send`). It never reads the inbox and is not a Google
sign-in. This page is everything needed to turn it on in production.

Order matters: **1. migrations → 2. Google Cloud → 3. Rumpty variables → 4. check.**

## 1. Apply the M9 and M10 migrations to the live database first

Gmail needs the tables from both migrations. Apply them (after M1–M8, which are already live)
from a trusted machine, never from CI:

```bash
DATABASE_URL='<live connection string>' DATABASE_SSL=require pnpm db:migrate
```

This applies, in order:

- `supabase/migrations/20261230000000_application_intelligence.sql` (M9: applications, drafts,
  approvals)
- `supabase/migrations/20261231000000_integrations_durable_execution.sql` (M10: Gmail
  connections, encrypted credentials, OAuth states, approval executions, follow-ups, dead letters)

`pnpm db:migrate` is idempotent and records each file in `supabase_migrations.schema_migrations`.
Afterwards `GET https://zuilt-40daed.rumptycloud.app/health` reports
`"migration":"20261231000000"`. If the four Gmail variables are set before the migration is
applied, the connect button fails with a server error until it is.

## 2. Google Cloud Console

Use a Google account that will own the app (a shared team account is better than a personal one).
Google renamed parts of the console ("OAuth consent screen" is now **Google Auth Platform**); both
names are given.

1. **Create a project.** <https://console.cloud.google.com/> → project picker → **New project** →
   name it `ZUILT` → **Create**, then select it.
2. **Enable the Gmail API.** **APIs & Services → Library** → search **Gmail API** → **Enable**.
3. **Configure the consent screen.** **APIs & Services → OAuth consent screen** (opens **Google
   Auth Platform**) → **Get started**:
   - **App information:** app name `ZUILT`, user support email.
   - **Audience:** **External** (members use their own Gmail accounts).
   - **Contact information:** your email → agree to the policy → **Create**.
   - **Branding:** add the app home page (the web app's URL), privacy policy and terms URLs, and
     under **Authorized domains** add `rumptycloud.app` and the web app's domain (for example
     `vercel.app`, or your own domain). Save.
4. **Add the send scope.** **Data Access** (older UI: "Scopes") → **Add or remove scopes** → find
   `.../auth/gmail.send` ("Send email on your behalf") → tick it → **Update** → **Save**. Add no
   other Gmail scope; ZUILT asks for `gmail.send` only and refuses a grant without it.
5. **Add test users.** **Audience → Test users → Add users** → the Gmail addresses that will try
   it while the app is in **Testing** (up to 100). Anyone else sees "access blocked".
6. **Create the OAuth client.** **Clients** (older UI: **Credentials → Create credentials → OAuth
   client ID**) → **Create client**:
   - **Application type:** **Web application**, name `ZUILT backend`.
   - **Authorized JavaScript origins:** leave empty (not needed).
   - **Authorized redirect URIs:** add exactly
     `https://zuilt-40daed.rumptycloud.app/api/integrations/gmail/callback`
     (no trailing slash, no query; it must match `GOOGLE_OAUTH_REDIRECT_URI` character for
     character).
   - **Create**, then copy the **Client ID** and **Client secret** (the secret is shown once;
     download the JSON if you want a copy, and keep it out of the repository).

### Testing vs. production: the 7-day token limit

While the app's publishing status is **Testing** with an External audience, Google issues
refresh tokens that **expire after 7 days** for any scope beyond name/email/profile — `gmail.send`
included. Every member would then have to reconnect Gmail weekly. ZUILT handles this safely: when
Google answers `invalid_grant` on refresh, the connection is marked **reconnect required**, the
approved email **waits** (nothing is lost or sent twice), Settings → Integrations shows
**Reconnect**, and after reconnecting the waiting email is sent once.

For long-lived tokens, **publish the app**: **Audience → Publish app** (status becomes "In
production"). `gmail.send` is a **sensitive** scope, so Google asks for **verification** (Verification
Center: app home page, privacy policy, a short video of the consent flow and why the scope is
needed; it usually takes days to weeks). Until verification is approved, members see a "Google
hasn't verified this app" warning and the app is limited to 100 users. Verification is not needed
to test with the test users above.

## 3. Variables on Rumpty (backend service `zuilt-40daed`)

Set these on the **Rumpty** service only — never on Vercel, never as `NEXT_PUBLIC_*`:

| Variable                    | Value                                                                  |
| --------------------------- | ---------------------------------------------------------------------- |
| `GOOGLE_CLIENT_ID`          | the OAuth client id from step 2.6                                      |
| `GOOGLE_CLIENT_SECRET`      | the OAuth client secret from step 2.6                                  |
| `GOOGLE_OAUTH_REDIRECT_URI` | `https://zuilt-40daed.rumptycloud.app/api/integrations/gmail/callback` |
| `ENCRYPTION_KEY`            | 32 random bytes, base64 (below)                                        |

Generate `ENCRYPTION_KEY` once and keep it safe:

```bash
openssl rand -base64 32
# or: node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
```

It encrypts refresh tokens and PKCE verifiers at rest (AES-256-GCM). **Changing or losing it
makes stored tokens unreadable**: every member has to reconnect Gmail.

Also check on Rumpty:

- **`APP_URL` must be the web app's public URL on Vercel** (the address members use, for example
  `https://<your-app>.vercel.app`), not the Rumpty URL and not a domain behind Vercel Deployment
  Protection. After Google, the callback sends the member to `APP_URL/app/settings/integrations`.
  The backend logs a warning at start if `APP_URL` points at the backend or at localhost.
- `CORS_ALLOWED_ORIGINS` contains that same web origin (already needed by every page).
- `DATABASE_URL` points at the live database with the migrations from step 1.

Redeploy the service after saving the variables.

## 4. Check it

1. `GET https://zuilt-40daed.rumptycloud.app/health` → `"integrations":{"gmail":{"configured":true}}`
   (a boolean only; no value is ever shown).
2. Rumpty logs at start: `gmail sending configured`. If something is wrong the log names the
   variable and the problem without its value, for example
   `gmail sending not configured: ENCRYPTION_KEY must be 32 bytes, base64-encoded`,
   `GOOGLE_OAUTH_REDIRECT_URI must end with /api/integrations/gmail/callback`, or
   `partial configuration, missing GOOGLE_CLIENT_SECRET`. A partial or malformed configuration
   never stops the service: Gmail stays "not configured" and everything else works.
3. In the web app: **Settings → Integrations → Connect Gmail** → Google consent (a test user while
   in Testing) → back on Settings → Integrations with "Gmail is connected."
4. Approve an email on an application (or let Autopilot approve it); the worker sends it within
   a few seconds and the application shows "Sent from Gmail"; the email is in the member's Gmail
   Sent folder.

## Troubleshooting

| Symptom                                       | Cause and fix                                                                                      |
| --------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| Google shows `redirect_uri_mismatch`          | The redirect URI in the Google client and `GOOGLE_OAUTH_REDIRECT_URI` differ. Make them identical. |
| Google shows "access blocked" / 403           | The account is not a test user while the app is in Testing. Add it (step 2.5) or publish.          |
| Back in ZUILT with `reason=scope_missing`     | The member unticked "Send email on your behalf". Connect again and keep it ticked.                 |
| Lands on a 404 or the Rumpty URL after Google | `APP_URL` on Rumpty is not the web app URL.                                                        |
| Members asked to reconnect every week         | App still in Testing (7-day tokens). Publish it.                                                   |
| `/health` says `configured: false`            | Read the start-up log line: it names the missing or malformed variable.                            |
