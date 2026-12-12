# API

Every endpoint registered in [worker/routes](../worker/routes), read from the
`router.get` / `router.post` / `router.patch` / `router.delete` calls. There are **78**
registrations: 2 on the public router and 76 on the authenticated router. Nothing below
is inferred; each entry links to the file that defines it.

The request-flow context is in [docs/ARCHITECTURE.md](ARCHITECTURE.md) §5–6; the tables
each endpoint touches are in [docs/DATABASE.md](DATABASE.md).

---

## 1. Conventions

### 1.1 Base URL and origin

All paths are rooted at `/api` on the same origin that serves the application. There is
one Worker ([worker/index.ts](../worker/index.ts)); any path not starting with `/api/`
is served from the `ASSETS` binding with a single-page-application fallback.

Because the client and the API share an origin, there is **no CORS configuration
anywhere in the repository** and no cookie is used. `HEAD` and `OPTIONS` are not
handled: only `GET`, `POST`, `PATCH` and `DELETE` are accepted, and any other method
returns `400 invalid_request` with an `Allow: GET, POST, PATCH, DELETE` header. In local
development, [vite.config.ts](../vite.config.ts) proxies `/api` from the Vite dev server
on port 5173 to `wrangler dev` on `127.0.0.1:8787`, so the client sees the same single
origin it will see in production.

Every response — including static assets and error bodies — carries the headers built by
`securityHeaders` in [worker/http.ts](../worker/http.ts): a self-only CSP whose
`connect-src` is `'self'` plus the Supabase origin and its `wss:` form (the AI provider
is deliberately absent), `x-content-type-options: nosniff`,
`referrer-policy: strict-origin-when-cross-origin`, `x-frame-options: DENY`,
`permissions-policy: camera=(), microphone=(), geolocation=(), interest-cohort=()`,
`cross-origin-opener-policy: same-origin`, `cross-origin-resource-policy: same-origin`,
and in production `strict-transport-security: max-age=31536000; includeSubDomains`.

### 1.2 Authentication

Two endpoints are public: `GET /api/health` and `GET /api/config`. Everything else
requires:

```
Authorization: Bearer <supabase access token>
```

The token is verified **locally** by [worker/auth.ts](../worker/auth.ts) before any
handler runs — see [docs/ARCHITECTURE.md](ARCHITECTURE.md) §6 step 3 for the exact
checks. In short: the algorithm must be one of `ES256`, `RS256`, `HS256` and is read
from an allowlist rather than used to select the verification method; `exp`, `iat`,
`iss`, `aud` (`authenticated`) and `sub` (a uuid) are all checked; a token longer than
8192 characters is rejected before parsing.

Authentication is then followed, on **every request**, by a membership lookup against
the database using the caller's own token. A `suspended` membership returns
`403 account_suspended`; a missing or non-active one returns `403 not_a_member`. There
is no caching of this result, which is what makes suspension take effect on the
suspended teacher's next request without any session-invalidation step.

**Permission levels** used in this document:

| Level           | Meaning                                                                                  |
| --------------- | ---------------------------------------------------------------------------------------- |
| _Public_        | no token                                                                                 |
| _Active member_ | a verified token plus an `active` membership — the default for every authenticated route |
| _Owner_         | additionally, the handler or an RLS policy restricts the row to `owner_id = auth.uid()`  |
| _Super Admin_   | additionally, `requireSuperAdmin(ctx.principal)` passes, i.e. `role = 'super_admin'`     |

Where "Owner" is listed, the enforcement mechanism is named: either an explicit
`owner_id` filter in the handler, or the RLS policies in
[supabase/migrations/0006_rls.sql](../supabase/migrations/0006_rls.sql). A row RLS hides
is indistinguishable from a row that does not exist, which is intentional: a `404` must
not confirm that an id exists for someone else.

### 1.3 Error shape

Defined by `ApiError.toBody` in [shared/errors.ts](../shared/errors.ts) and serialised
by `errorResponse` in [worker/http.ts](../worker/http.ts):

```json
{
  "error": {
    "code": "validation_failed",
    "message": "Some of the information provided is not valid.",
    "fields": { "endTime": "the period must not end before it starts" },
    "requestId": "0f3c…"
  }
}
```

`fields` appears only for field-level validation failures and is produced only from the
application's own Zod schemas — never from an upstream error. `requestId` is a
`crypto.randomUUID()` generated per request and echoed so a user report can be matched
to a log line; it carries no information itself. The HTTP status is **derived from the
code**, so a route cannot answer `200` with an error body. An `ApiError`'s internal
`detail` is never serialised; it goes to the Worker log, which redacts it.

Full code table from `ERROR_CODES` and `ERROR_MESSAGES`:

| Code                     | Status | Message shown to the teacher                                                                                                                           |
| ------------------------ | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `invalid_request`        | 400    | That request could not be understood.                                                                                                                  |
| `validation_failed`      | 400    | Some of the information provided is not valid.                                                                                                         |
| `payload_too_large`      | 413    | That is larger than the allowed size.                                                                                                                  |
| `unsupported_media_type` | 415    | That file type is not accepted.                                                                                                                        |
| `unauthenticated`        | 401    | Please sign in to continue.                                                                                                                            |
| `session_expired`        | 401    | Your session has expired. Please sign in again.                                                                                                        |
| `forbidden`              | 403    | You do not have access to this.                                                                                                                        |
| `account_suspended`      | 403    | This account is suspended. Please contact your school administrator.                                                                                   |
| `not_a_member`           | 403    | This account is not a member of the school workspace.                                                                                                  |
| `mfa_required`           | 403    | Confirm your identity to make this change.                                                                                                             |
| `not_found`              | 404    | That item could not be found.                                                                                                                          |
| `conflict`               | 409    | That change conflicts with the current version. Reload and try again.                                                                                  |
| `lesson_not_approved`    | 409    | Approve this lesson before using it with a class. Open it, check it over, and press Approve.                                                           |
| `quiz_not_approved`      | 409    | Approve this quiz before using it with a class. Open it, check the questions and answers, and approve it.                                              |
| `quiz_has_results`       | 409    | This quiz has recorded class results, so it is part of the term’s record. Archive it instead — it stays out of your way and the results stay accurate. |
| `already_exists`         | 409    | That already exists.                                                                                                                                   |
| `rate_limited`           | 429    | Too many requests. Please wait a moment and try again.                                                                                                 |
| `ai_quota_exhausted`     | 429    | The school’s daily AI cap has been reached. Planning, editing and saved lessons still work.                                                            |
| `ai_busy`                | 429    | The school's AI is busy right now. Try again in a minute — planning, editing and saved lessons still work.                                             |
| `internal_error`         | 500    | Something went wrong. Please try again.                                                                                                                |
| `ai_invalid_output`      | 502    | The AI returned something unusable. Try again or write the section yourself.                                                                           |
| `ai_unavailable`         | 503    | The AI assistant is unavailable right now. You can still write the lesson yourself.                                                                    |
| `upstream_unavailable`   | 503    | A service this depends on is unavailable. Please try again shortly.                                                                                    |
| `feature_not_configured` | 503    | This feature has not been configured by your administrator.                                                                                            |
| `ai_timeout`             | 504    | The AI took too long to respond. Try a shorter request.                                                                                                |

`mfa_required` is raised by `requirePrivileged` on privileged administration actions when
the caller has enrolled a second factor but did not use it in this session.

Two codes set a `Retry-After` header: `rate_limited` → `60`, `ai_quota_exhausted` →
`3600`.

**Errors every authenticated endpoint can return**, and which are therefore not repeated
on each entry below:

- `401 unauthenticated` — missing, malformed or unverifiable token.
- `401 session_expired` — the token's `exp` has passed.
- `403 account_suspended`, `403 not_a_member` — from the membership lookup.
- `404 not_found` — no route matches the path at all.
- `400 invalid_request` with an `Allow` header — the path matches a route registered
  under different methods.
- `429 rate_limited` — see §1.5.
- `503 upstream_unavailable` — PostgREST unreachable, timed out, or returned a status
  the client maps that way; also a `401`/`403` from PostgREST becomes `403 forbidden`.
- `503 feature_not_configured` — `SUPABASE_URL` or `SUPABASE_ANON_KEY` absent, so
  `capabilities.database` is false.
- `500 internal_error` — anything unhandled, and any PostgREST status not otherwise
  mapped.

### 1.4 Request bodies and pagination

**Bodies.** `readJson` in [worker/http.ts](../worker/http.ts) requires a
`content-type` containing `application/json`, rejects a declared `content-length` over
512 KiB and then rejects an actual length over the same limit, and parses against a Zod
schema from [shared/api.ts](../shared/api.ts). Every schema is `.strict()`, so an
unknown key fails the whole request — this is the mass-assignment guard. No write schema
contains `ownerId`, `workspaceId`, `role` or the caller's own `status`; those are always
derived from the session.

The one endpoint that does **not** take JSON is
`POST /api/imports/timetable/preview`, which reads the raw body as bytes.

**Path parameters.** A `:id` segment is validated by `requireUuid`, which requires a
canonical `8-4-4-4-12` hexadecimal uuid and throws
`400 invalid_request` with `fields: { id: 'expected an identifier' }` before any
database call.

**Pagination.** `ListQuerySchema` ([shared/api.ts](../shared/api.ts)) is `.strict()` and
accepts:

| Parameter                        | Type                                | Default | Bound                       |
| -------------------------------- | ----------------------------------- | ------- | --------------------------- |
| `limit`                          | coerced integer                     | 50      | 1 – 100 (`LIMITS.pageSize`) |
| `offset`                         | coerced integer                     | 0       | 0 – 100 000                 |
| `subjectId`, `classId`, `termId` | uuid                                | —       | optional                    |
| `grade`                          | string                              | —       | max 20                      |
| `language`                       | `en` \| `te` \| `both`              | —       | optional                    |
| `status`                         | `draft` \| `approved` \| `archived` | —       | optional                    |
| `search`                         | string                              | —       | max 120                     |
| `scope`                          | `mine` \| `shared` \| `all`         | `mine`  | —                           |

Because the schema is strict, **sending an unrecognised query parameter to any endpoint
that uses `ListQuerySchema` is a `400 validation_failed`**, and so is sending a
parameter that endpoint ignores. Each entry below lists which of these fields the
handler actually uses; the others are accepted and discarded.

Note that `scope` defaults to `mine`, so list endpoints that honour it return only the
caller's own rows unless `scope=shared` or `scope=all` is passed. For those values the
handler adds no filter and relies on RLS, which exposes the caller's own rows plus
explicitly shared ones.

No list response is wrapped in a pagination envelope: there is no total count, no
`hasMore` flag and no cursor. The client infers the end of a list from a short page.

`DateRangeQuerySchema` is used by the range endpoints: `from` and `to`, both
`YYYY-MM-DD`, both required, with `from <= to` enforced by a refinement.

### 1.5 Rate limits

Fixed-window counters in Postgres, from `RATE_LIMITS` in
[worker/ratelimit.ts](../worker/ratelimit.ts):

| Bucket   | Limit | Window | Applied to                                                                                          |
| -------- | ----- | ------ | --------------------------------------------------------------------------------------------------- |
| `api`    | 240   | 60 s   | by **IP** before any token work on every authenticated request; then by **user id** for every `GET` |
| `write`  | 90    | 60 s   | by user id for `POST`, `PATCH` and `DELETE` outside `/api/admin/`                                   |
| `admin`  | 30    | 60 s   | by user id for every path under `/api/admin/`, of any method                                        |
| `ai`     | 10    | 60 s   | by user id, additionally, inside `/api/ai/generate`, `/api/ai/regenerate` and `/api/ai/translate`   |
| `upload` | 12    | 300 s  | by user id, additionally, inside `/api/attachments/upload-url` and `/api/imports/timetable/preview` |

The IP comes from `CF-Connecting-IP`, which Cloudflare sets and a client cannot forge;
`X-Forwarded-For` is deliberately not consulted, because it is attacker-controlled and
would let one client occupy unlimited buckets. An absent header yields the bucket
`api:ip:unknown`.

So an authenticated `GET` consumes from two buckets (`api` by IP and `api` by user), an
ordinary write from `api`+`write`, an admin call from `api`+`admin`, an AI call from
`api`+`write`+`ai`, and an upload from `api`+`write`+`upload`.

**The limiter fails open.** If `app_rate_limit_hit` cannot be reached,
`enforceRateLimit` logs the exception with `note: 'limiter unavailable, allowing'` and
returns, so the request proceeds unlimited. A brief database outage degrades rate
limiting rather than the whole application.

Note that the `admin` bucket is selected by `limitFor` for all `/api/admin/` paths, and
three admin handlers (`POST /api/admin/invites`, `PATCH /api/admin/teachers/:id/status`,
`PATCH /api/admin/settings`) call `enforceRateLimit(…, 'admin', …)` a second time. Those
calls therefore consume two units from the same 30-per-minute bucket, giving an
effective limit of 15 per minute for them.

### 1.6 Idempotency

- **AI endpoints** require an `idempotencyKey` in the body (8–128 characters). The same
  key with the same request fingerprint returns the stored response with
  `replayed: true` and spends no quota. The same key with a _different_ fingerprint is
  refused as `400 invalid_request`. A key whose request is still running returns
  `409 conflict`. See `app_ai_reserve` in [docs/DATABASE.md](DATABASE.md) §12.3.
- **`POST /api/push/subscribe`** is idempotent by endpoint: the caller's existing row is updated
  (`200`, `updated: true`) rather than duplicated (`201`, `updated: false`).
- **`POST /api/imports/timetable/commit`** is idempotent by the unique constraint on
  `schedule_slots`, and single-use by preview id: the preview row is deleted after a
  commit.
- **Other `POST` endpoints are not idempotent.** Where a unique constraint exists it
  turns a repeat into `409 already_exists` (exceptions, calendar days, quiz results,
  shares, terms, subject codes, classes); where none exists, a repeat creates a second
  row (lessons without a `periodKey`, quizzes, tasks, class logs, topics, resource
  links, carry-forwards with a different `fromPeriodDate`).
- **`DELETE` endpoints are idempotent in effect but differ in their response.** Those
  that call `db.delete` directly return `204` whether or not a row matched
  (`/api/lessons/:id`, `/api/quizzes/:id`, `/api/slots/:id`, `/api/exceptions/:id`,
  `/api/push/subscribe`, `/api/resources/:id/share`). Those that read first return `404`
  on a second call (`/api/attachments/:id`, `/api/admin/invites/:id`). `DELETE
/api/classes/:id` and `DELETE /api/tasks/:id` return `404` once the row no longer
  matches.

---

## 2. Public endpoints

Registered by `registerPublicRoutes` in
[worker/routes/core.ts](../worker/routes/core.ts) on the public router, which is matched
**before** any authentication work.

### `POST /api/claim-invitation`

- **Purpose.** Links an outstanding invitation to the signed-in user's own account.
- **Permission.** Authenticated, but deliberately **not** a member — this is registered
  on the public router because the caller is in the one state `requirePrincipal` rejects.
  The bearer token is still fully verified; only the membership requirement is skipped.
- **Why it exists.** `app_handle_new_user` claims an invitation only when an account is
  created already confirmed or is first confirmed (migration `0039`). An invited teacher
  whose account was already confirmed would otherwise remain at "No workspace found"
  permanently, with no self-service route, because public registration is disabled.
- **Request body.** None (`{}`).
- **Response `200`.** `{ claimed: boolean, workspaceId: string | null }`.
- **Side effects.** On success, sets `memberships.user_id`, `status = 'active'` and
  `activated_at`, clears `invited_email`, and creates a `profiles` row.
- **Idempotency.** Safe to call repeatedly. A second call returns
  `{ claimed: false, workspaceId }` for an existing member and
  `{ claimed: false, workspaceId: null }` when there is nothing to claim.
- **Security.** The email is read from `auth.users` inside the database function, never
  from the request, so a caller cannot claim an invitation addressed to anyone else.
  Rate limited on the `admin` bucket.

### `GET /api/health`

- **Purpose.** Report whether each capability is configured, so an uptime check or a
  fresh deployment can be diagnosed without reading logs.
- **Permission.** Public.
- **Parameters.** None.
- **Request body.** None.
- **Response `200`.**
  ```json
  {
    "status": "ok",
    "appName": "LessonWell",
    "capabilities": { "database": true, "ai": true, "push": false },
    "configurationProblems": 1
  }
  ```
  `status` is `"ok"` when `capabilities.database` is true, otherwise
  `"unconfigured"`. `configurationProblems` is a **number** in production and the
  **array of problem strings** in development — the branch is
  `ctx.config.isProduction ? problems.length : problems`. The strings come from
  `configProblems` in [worker/env.ts](../worker/env.ts) and name missing variables
  (`'SUPABASE_URL is not set'`, `'SUPABASE_ANON_KEY is not set'`,
  `'SUPABASE_SERVICE_ROLE_KEY is not set (admin and scheduled tasks disabled)'`,
  `'SUPABASE_URL must be https'`, `'SUPABASE_URL is not a valid URL'`) but never echo a
  value.
- **Errors.** None in normal operation.
- **Side effects.** None. **It makes no database call**, so it cannot detect a paused or
  unreachable Supabase project — it reports only on configuration.
- **Idempotency.** Safe and repeatable.
- **Validation.** None; it takes no input.

### `GET /api/config`

- **Purpose.** The configuration the browser legitimately needs before sign-in.
- **Permission.** Public.
- **Parameters.** None.
- **Response `200`.**
  ```json
  {
    "appName": "LessonWell",
    "timezone": "Asia/Kolkata",
    "supabaseUrl": "https://….supabase.co",
    "supabaseAnonKey": "eyJ…",
    "capabilities": { "database": true, "ai": true, "push": true },
    "vapidPublicKey": "BG…"
  }
  ```
  `supabaseUrl` and `supabaseAnonKey` are `null` when unset. `vapidPublicKey` is `null`
  unless `capabilities.push` is true. Everything here is public by design: the anon key
  is designed to be shipped to browsers and is useless without a valid JWT because RLS
  denies by default, and the VAPID **public** key is public by specification. No secret
  is reachable — the service-role key, the Gemini key and the VAPID private key are not
  in this object.
- **Side effects.** None.
- **Consumed by** `getPublicConfig` in [src/lib/auth.ts](../src/lib/auth.ts), which
  fetches it with `credentials: 'omit'` before constructing the Supabase Auth client.

---

## 3. Profile, push, quotes and the trash

Registered by `registerMeRoutes` in
[worker/routes/core.ts](../worker/routes/core.ts).

### `GET /api/me`

- **Purpose.** The signed-in teacher's profile, membership, workspace and capabilities,
  in one call.
- **Permission.** Active member. The profile read is restricted to `id = auth.uid()` by
  both an explicit filter and the `profiles_select` policy; the workspace read by
  `workspaces_select`.
- **Response `200`.** `{ user: { id, email, displayName, preferredLanguage, onboarded },
membership: { workspaceId, role, status }, workspace: { id, name, timezone,
teaching_days, default_language } | null, capabilities }`. `onboarded` is
  `Boolean(profile.onboarded_at)`. `email` comes from the verified JWT, not the
  database. If the profile row is missing, `displayName` falls back to `''` and
  `preferredLanguage` to `'en'` rather than erroring.
- **Side effects.** None.

### `PATCH /api/me`

- **Purpose.** Update the caller's own display name, preferred language, or onboarding
  state.
- **Permission.** Owner — `profiles_update` permits only `id = auth.uid()`, and the
  handler filters on the same id.
- **Request body.** `UpdateProfileSchema`, declared inline in
  [worker/routes/core.ts](../worker/routes/core.ts) (not in `shared/api.ts`):
  `{ displayName?: string (1–120, trimmed), preferredLanguage?: 'en'|'te'|'both',
onboarded?: boolean }`, `.strict()`.
- **Response `200`.** `{ profile: { id, display_name, preferred_language, onboarded_at } }`.
- **Errors.** `400 invalid_request` when the body parses but yields an empty patch.
  `400 validation_failed` on a bad field or an unknown key.
- **Side effects.** `onboarded: true` sets `onboarded_at` to the current timestamp;
  `false` sets it to `null`. The `profiles_touch` trigger updates `updated_at`.
- **Idempotency.** Idempotent for `displayName` and `preferredLanguage`; `onboarded:
true` rewrites the timestamp on each call.

### `POST /api/push/subscribe`

- **Purpose.** Register or refresh a browser push subscription and its reminder time.
- **Permission.** Active member; the row is pinned to `user_id = auth.uid()` by
  `push_write`.
- **Request body.** `PushSubscribeSchema`: `{ endpoint: url (max 1000), keys: { p256dh:
1–200, auth: 1–100 }, reminderTime?: 'HH:MM' (default '07:00') }`, `.strict()`.
- **Validation.** Beyond the schema, the handler re-parses `endpoint` as a URL and
  requires `https:`, so the scheduled sender cannot be pointed at an arbitrary or
  plaintext host.
- **Response `200`** `{ "subscribed": true, "updated": true }` when the caller's row for
  that endpoint was updated; **`201`** `{ "subscribed": true, "updated": false }` when a
  new row was inserted.
- **A shared browser.** If another account holds the endpoint, the handler calls
  `app_release_push_endpoint`, which removes that row only when the endpoint **and both
  keys** match, then inserts again. Otherwise the answer is `409 already_exists`.
- **Errors.** `503 feature_not_configured` when `capabilities.push` is false.
  `400 validation_failed` with `fields.endpoint` for a non-URL or non-https endpoint.
- **Side effects.** On update, resets `enabled = true` and `failure_count = 0`, which is
  how a subscription retired after repeated failures is revived.
- **Idempotency.** Idempotent by endpoint, because of
  `push_subscriptions_unique (endpoint)`.

### `DELETE /api/push/subscribe`

- **Purpose.** Unsubscribe one device, or all of the caller's devices.
- **Query.** `endpoint=<push endpoint>` removes just that device. With **no** `endpoint`
  parameter, every device belonging to the caller is removed. An empty one, or one over
  1000 characters, is `400 invalid_request`.
- **Permission.** Owner — filtered on `user_id = auth.uid()`.
- **Response `204`.** No body.
- **Errors.** No capability check, so it works after push has been switched off.
- **Side effects.** Cascades to the `reminder_runs` rows for those subscriptions.

### `GET /api/push/status`

- **Purpose.** Tell the client whether push is available and list the caller's
  subscriptions.
- **Permission.** Owner — filtered on `user_id = auth.uid()`.
- **Response `200`.** `{ available: false, subscriptions: [] }` when
  `capabilities.push` is false — a normal `200`, not an error. Otherwise
  `{ available: true, subscriptions: [{ id, endpoint, reminder_time, enabled,
failure_count, last_success_at, created_at }] }`, capped at 50 rows and filtered to
  `enabled = true` — a disabled row (expired, or retired after repeated failures) will
  not receive anything, so it is not counted as "subscribed". `endpoint` is returned so a
  browser can find its own row; `p256dh` and `auth` are never selected.

### `GET /api/quotes`

- **Purpose.** The workspace's active board quotes.
- **Permission.** Active member — `quotes_select` requires
  `app_is_active_member(workspace_id)`.
- **Response `200`.** `{ quotes: [{ id, text_en, text_te, attribution }] }`, filtered to
  `active = true` and capped at 100. Not paginated.

### `GET /api/admin/quotes`

- **Purpose.** Manage the pool, including a retired quote (so it can be
  reactivated rather than retyped).
- **Permission.** **Super Admin** — `requireSuperAdmin`, matching
  `quotes_admin_write`, which 0017 deliberately left at `app_is_super_admin`
  rather than widening it the way `terms` was: "no route for it changed, and
  widening a policy no route exercises would be unreachable surface." This is
  that route.
- **Response `200`.** `{ quotes: [{ id, text_en, text_te, attribution, active,
created_at }] }`, every quote in the workspace, newest first, capped at 200.

### `POST /api/admin/quotes`

- **Permission.** Super Admin, as above.
- **Request body.** `CreateQuoteSchema`: `{ textEn: ≤500, textTe: ≤500, attribution:
≤160 (default ''), active: boolean (default true) }`, `.strict()`, refined so at
  least one of `textEn`/`textTe` is non-empty (the database repeats this as
  `quotes_has_text`).
- **Response `201`.** `{ quote: { id, text_en, text_te, attribution, active,
created_at } }`.
- **Side effects.** Writes a `catalog.quote_update` audit event.

### `PATCH /api/admin/quotes/:id`

- **Permission.** Super Admin, as above.
- **Request body.** `UpdateQuoteSchema` — the same shape as `CreateQuoteSchema`, a
  full replace.
- **Response `200`.** `{ quote: { id, text_en, text_te, attribution, active,
created_at } }`.
- **Errors.** `404 not_found` for an id outside the caller's workspace.
- **Side effects.** Writes a `catalog.quote_update` audit event.

### `DELETE /api/admin/quotes/:id`

- **Permission.** Super Admin, as above.
- **Response `204`.** No body.
- **Errors.** `404 not_found` for an id outside the caller's workspace.
- **Side effects.** Writes a `catalog.quote_update` audit event with
  `metadata.status = 'deleted'`.

### `GET /api/trash`

- **Purpose.** What the caller has thrown away in the last 7 days, across all four
  trashable kinds.
- **Permission.** Owner, and **only** the owner. The handler calls `app_trash_list`,
  which takes no parameter for whose trash to read: there is no `?scope=`, no
  administrator path, and migration 0030 narrowed the Super Admin's widened read to
  exclude trashed rows. A trash is the most private thing in the product.
- **Why an RPC and not a `select`.** 0030 puts `deleted_at is null` in the SELECT
  policies, so a trashed row is invisible to its own owner through an ordinary query.
  `app_trash_list` is `security definer` and re-asserts the membership check inside its
  body — the `app_shared_lesson` pattern.
- **Query.** None. Capped at 200 rows in SQL, newest first.
- **Response `200`.**
  `{ items: [{ kind: 'lesson'|'quiz'|'topic'|'resource', id, title, deletedAt, daysLeft }], retentionDays: 30 }`.
  `daysLeft` is computed in the Worker, not in SQL, so a screen can say "4 days left"
  rather than printing a date a teacher has to subtract from. It never goes below 0.
- **Errors.** Only the common ones.

### `POST /api/trash/restore`

- **Purpose.** Put one item back.
- **Permission.** Owner. `app_restore_item` re-reads `auth.uid()` itself.
- **Request body.** `RestoreFromTrashSchema`:
  `{ kind: 'lesson'|'quiz'|'topic'|'resource', id: uuid }`, `.strict()`. There is no
  `workspaceId` or `ownerId` — CLAUDE.md rule 2.
- **Response `200`.** `{ "restored": true }`.
- **Side effects.** Restoring a lesson or quiz brings back only the library entries that
  the same trash removed; one removed earlier stays in the trash, also after the trash has
  been emptied (migration `0038`).
- **Errors.** `404 not_found` when the function reports no row. Already restored, already
  purged and never the caller's are **all** `404`: distinguishing them would tell a caller
  whether somebody else's id exists.
- **Side effects.** Clears `deleted_at`. It does **not** touch `status`, so a lesson that
  was `archived` when it was trashed comes back archived rather than as a draft. A
  restored lesson reclaims its `period_key` slot, which is free because
  `lessons_period_unique` ignores trashed rows — unless the teacher has since written a
  replacement for that period, in which case the restore fails on the unique index and
  surfaces as `409 already_exists`.
- **Not an ordinary `PATCH`,** because the UPDATE policy's `USING` clause refuses a
  trashed row. That is deliberate: restore is one audited path rather than any client
  that can write a column.

### `POST /api/trash/empty`

- **Purpose.** Empty the trash early — one item, one kind, or everything.
- **Permission.** Owner.
- **Request body.** `EmptyTrashSchema`:
  `{ kind?: 'lesson'|'quiz'|'topic'|'resource'|null, id?: uuid|null }`, `.strict()`, both
  defaulting to `null`. Both null means **everything in the caller's trash**.
- **Response `200`.** `{ emptied: <number of rows marked> }`.
- **Side effects.** This does **not** delete. `app_empty_trash` back-dates `deleted_at`
  past the retention window so the ordinary 15-minute purge collects the rows on its next
  tick, including their storage objects — which no Postgres function can remove. One code
  path owns destruction, so "empty now" can never become the route that leaks files into
  the bucket. The items are gone from the teacher's trash immediately; the files follow
  shortly.
- **Emptying frees no upload quota.** Trashed attachments stopped counting towards the
  500-file allowance when their lesson was trashed, so there is nothing here to reclaim.
- **Errors.** Only the common ones. An empty trash is `{ "emptied": 0 }`, not a `404`.
- **Idempotency.** Idempotent in effect; a repeat marks nothing and returns `0`.

---

## 4. Curriculum

Registered by `registerCurriculumRoutes` in
[worker/routes/curriculum.ts](../worker/routes/curriculum.ts). Every handler uses
`userClient`, so RLS is the enforcement layer and the handlers only have to be correct
about shape.

### `GET /api/subjects`

- **`?scope`.** `mine` (the default) returns the shared catalogue plus the caller's own
  private subjects — what every picker in the application needs. `scope=all` additionally
  returns **other teachers' private subjects** and is **Super Admin only** (`403
forbidden` otherwise). It is what the eye on the Classes & subjects screen sends.
- **The visibility filter is explicit, and must stay that way.** It was once absent, with
  a comment explaining that RLS already narrowed the result. That stopped being true when
  [0022](../supabase/migrations/0022_super_admin_sees_private_subjects.sql) let a Super
  Admin read every private subject: without the filter, forty teachers' private
  inventions would appear in the Super Admin's own Planner and Assistant pickers as
  subjects they do not teach. Same shape as the `loadTeachingDays`, `GET /api/slots` and
  `GET /api/classes` regressions — a widened policy under a query that still assumed the
  old one.
- **`?status=archived`** includes archived rows; they are hidden otherwise.

- **Purpose.** The subjects visible to the caller: the shared catalogue plus their own
  private ones.
- **Permission.** Active member. No visibility filter is applied in the handler, on
  purpose — `subjects_select` already restricts the result to
  `visibility = 'shared' or owner_id = auth.uid()`, and duplicating it here would risk
  disagreeing with the policy.
- **Query.** `ListQuerySchema`; uses `status`, `limit`, `offset`. When `status` is
  anything other than `archived`, a filter `archived = false` is added — so
  `?status=archived` is the only way to include archived rows, and it includes
  non-archived ones too.
- **Response `200`.** `{ subjects: [{ id, code, name, name_te, colour, visibility,
owner_id, archived }] }`, ordered `name.asc`.

### `POST /api/subjects`

- **Purpose.** Create a private custom subject, or — for a Super Admin — a shared
  catalogue entry.
- **Permission.** Active member for `visibility: 'private'`; **Super Admin** for
  `visibility: 'shared'`. Checked twice: `requireSuperAdmin`-equivalent logic in the
  handler gives a clear message, and `subjects_insert_own` / `subjects_admin_all` enforce
  it in the database regardless.
- **Request body.** `CreateSubjectSchema`: `{ name: 1–80, nameTe?: ≤80 (default ''),
code: 2–40 lowercased, `^[a-z0-9][a-z0-9_-]*$`, visibility?: 'private'|'shared'
(default 'private'), colour?: '#rrggbb' (default '#1f5f4f') }`, `.strict()`.
- **Response `201`.** `{ subject: { …SUBJECT_FIELDS } }`.
- **Errors.** `403 forbidden` when a non-admin requests `visibility: 'shared'`.
  `409 already_exists` when the code is taken (`subjects_code_unique`).
  `400 validation_failed` on a malformed code or colour.
- **Side effects.** `owner_id` is `null` for a shared subject and the caller's id for a
  private one — never taken from the body. A shared creation writes a
  `catalog.subject_create` audit event with `metadata.code`.
- **Idempotency.** Not idempotent; a repeat is a `409` because of the unique code.

### `PATCH /api/subjects/:id`

- **Purpose.** Rename, recolour or archive a subject.
- **Permission.** Owner for a private subject (`subjects_update_own`); Super Admin for a
  shared one (`subjects_admin_all`). `subjects_update_own` additionally pins
  `visibility = 'private'` in its `WITH CHECK`, so a teacher cannot promote their
  subject into the catalogue.
- **Path.** `id` — uuid.
- **Request body.** `UpdateSubjectSchema` — **hand-written, not**
  `CreateSubjectSchema.partial()`: zod re-applies a field's `.default()` when it is
  omitted, which made archiving a subject (`{ archived: true }` alone) also silently
  reset `nameTe` and `colour` to their create-time defaults (found while building
  migration 0036's per-task reminders, which hit the identical bug in
  `UpdateTaskSchema`; see the comment in `shared/api.ts`). The schema now declares
  exactly the fields the handler's allowlist reads — `name?`, `nameTe?`, `colour?`,
  `archived?: boolean` — each `.optional()` with no default, `.strict()`. `code` and
  `visibility` are no longer accepted at all: they were previously accepted by the
  schema and then silently ignored by the handler's allowlist, so a subject's code
  could never be changed through this endpoint either way.
- **Response `200`.** `{ subject: { … } }`.
- **Errors.** `400 invalid_request` when the patch is empty. `404 not_found` when no row
  matched — which covers both a missing row and one RLS hid.
- **Side effects.** Archiving is the soft-delete path; see
  [docs/DATABASE.md](DATABASE.md) §9. A change to `archived` writes a Worker log line
  (`code: 'subject.archive'`) but **no audit event**.

### `GET /api/classes`

- **Permission.** Owner — `classes_select_own`.
- **Query.** `ListQuerySchema`; uses `subjectId`, `limit`, `offset`. `archived = false`
  is always applied, so there is no way to list archived classes through the API.
- **Response `200`.** `{ classes: [{ id, name, grade, section, subject_id, archived }] }`,
  ordered `grade.asc,section.asc`.

### `POST /api/classes`

- **Request body.** `CreateClassSchema`: `{ name: 1–80, grade: 1–20, section?: ≤20
(default ''), subjectId: uuid }`, `.strict()`.
- **Response `201`.** `{ class: { … } }`.
- **Errors.** `409 already_exists` on `classes_unique`.
  `500 internal_error` if `subjectId` names a subject the caller cannot see — the foreign
  key fails rather than producing a `404`.
- **Side effects.** `workspace_id` and `owner_id` come from the session.

### `PATCH /api/classes/:id`

- **Purpose.** Correct a class: its name, grade, section, or whether it is archived.
- **Permission.** The owner, or an administrator for a class the office entered
  (`classes_update_own` / 0019's `classes_update_admin`). No `owner_id` filter is applied
  in the route, deliberately: adding one would break the second case.
- **Request body.** `UpdateClassSchema`, `.strict()`.
- **What is NOT patchable, and why.** `subjectId` is absent: a class carries lessons,
  topics, quizzes and results, and repointing it would silently move all of that history
  into a subject it was never taught under. `teacherId` is absent: handing a class to
  another teacher moves its rows out of the first teacher's view and is a bigger decision
  than a rename.
- **`archived: false` is how a class comes back.** Until this route existed, `DELETE
/api/classes/:id` archived a class and `GET /api/classes` filtered archived rows
  unconditionally, so an archived class could never appear in any list and nothing could
  undo it. The list now takes `?status=archived`.

### `DELETE /api/classes/:id`

- **Purpose.** Archive a class. **It does not delete.** The handler issues
  `update classes set archived = true`, because historical lessons, logs and reports
  reference the row.
- **Permission.** Owner — `classes_update_own`.
- **Response `204`.** No body.
- **Errors.** `404 not_found` when no row matched, which includes a second call on an
  already-archived class only if it no longer matches the filter — it does still match,
  so a repeat returns `204`.
- **Idempotency.** Idempotent.

### `GET /api/terms`

- **Permission.** Active member — `terms_select`.
- **Query.** None. Fixed `limit: 50`, ordered `start_date.asc`. Not paginated.
- **Response `200`.** `{ terms: [{ id, name, start_date, end_date }] }`.

### `POST /api/terms`

- **Permission.** An administrator — `requireAdmin` first, then `terms_admin_write`
  (widened from Super Admin only in 0017: "term dates are office work, so the
  policies follow the routes"). Uses `userClient`, not the service role, so the
  policy is the real boundary.
- **Request body.** `CreateTermSchema`: `{ name: 1–60, startDate: 'YYYY-MM-DD',
endDate: 'YYYY-MM-DD' }`, `.strict()`, refined so `startDate <= endDate` (error on
  `endDate`: "the term must not end before it starts"). The database repeats the rule as
  `terms_order`.
- **Response `201`.** `{ term: { id, name, start_date, end_date } }`.
- **Errors.** `403 forbidden` for a teacher. `409 already_exists` on `terms_unique`.
- **Side effects.** Writes a `catalog.term_update` audit event. Note the action name is
  `…_update` even for a creation; there is no `catalog.term_create` action.

### `PATCH /api/terms/:id`

- **Permission.** An administrator — `requireAdmin`, then `terms_admin_write`.
- **Request body.** `UpdateTermSchema`, the same shape and validation as
  `CreateTermSchema` — a full replace, not a partial patch.
- **Response `200`.** `{ term: { id, name, start_date, end_date }, refiled: number }`.
  `refiled` is `app_recompute_terms`' own count: how many rows across `lessons`,
  `quiz_results`, `class_logs` and `quizzes`, workspace-wide, changed `term_id` as a
  result (0041) — not only rows that named this term.
- **Errors.** `403 forbidden` for a teacher. `404 not_found` for an id outside the
  caller's workspace.
- **Side effects.** Writes a `catalog.term_update` audit event with `metadata.count`
  set to the same `refiled` figure.

### `DELETE /api/terms/:id`

- **Permission.** An administrator — `requireAdmin`, then `terms_admin_write`.
- **Response `204`.** No body.
- **Errors.** `404 not_found` for an id outside the caller's workspace.
- **Side effects.** The FK from every table naming a term is `on delete set null`
  (0002, 0004); in practice a row never reaches that null state, because the FK's
  SET NULL runs as an UPDATE and fires the row's own `_term` BEFORE UPDATE trigger
  (0023) on the way through, which recomputes `term_id` from the row's own date and
  finds whichever other term now covers it. `app_recompute_terms` still runs
  afterwards as a defensive no-op. Writes a `catalog.term_delete` audit event.

### `GET /api/topics`

- **Permission.** Owner — `syllabus_topics_select_own`.
- **Query.** `ListQuerySchema`; uses `subjectId`, `classId`, `termId`, `limit`,
  `offset`.
- **Response `200`.** `{ topics: [{ id, subject_id, class_id, term_id, unit, title,
title_te, objectives, sequence, status }] }`, ordered `sequence.asc,title.asc`.

### `POST /api/topics`

- **Request body.** `CreateTopicSchema`: `{ subjectId: uuid, classId?: uuid|null,
termId?: uuid|null, unit?: ≤120, title: 1–200, titleTe?: ≤200, objectives?: string[]
(≤10 entries, each ≤300), sequence?: 0–999 }`, `.strict()`.
- **Response `201`.** `{ topic: { … } }`.
- **Validation.** The 10-objective bound is enforced by Zod and again by
  `topics_objectives_bounded`; `topics_objectives_array` guards the `jsonb` type.
- **Idempotency.** Not idempotent — there is no unique key on topics, so a repeat creates
  a duplicate.

### `PATCH /api/topics/:id/progress`

- **Purpose.** Move a topic through its teaching status.
- **Permission.** Owner — `syllabus_topics_update_own`.
- **Request body.** `UpdateTopicProgressSchema`: `{ status: 'not_started' |
'in_progress' | 'taught' | 'needs_revision' }`, `.strict()`.
- **Response `200`.** `{ topic: { … } }`.
- **Errors.** `404 not_found` when no row matched.
- **Idempotency.** Idempotent.

---

## 5. Schedule

Registered by `registerScheduleRoutes` in
[worker/routes/schedule.ts](../worker/routes/schedule.ts). The three read endpoints go
through `loadTeachingDays`, so Today, the planner week and anything else built on it
agree on what "the periods on this date" means; the collapsing itself is the pure
`buildTeachingDay` in [shared/day.ts](../shared/day.ts).

### `GET /api/today`

- **Purpose.** Everything the Today screen needs in one call: today's and tomorrow's
  resolved periods, the current period and its phase, the board quote, due tasks and the
  list of tomorrow's periods with no lesson attached.
- **Permission.** Owner for the schedule, lessons and tasks; active member for the
  quotes and calendar. All through RLS.
- **Query.** None. The date comes from `todayInZone(ctx.config.timezone)` — the
  Worker's `SCHOOL_TIMEZONE`, **not** the workspace row's `timezone` column.
- **Response `200`.**
  ```
  { date, timezone, day: TeachingDay|undefined, tomorrow: TeachingDay|undefined,
    current: { periodKey, phase } | null,
    quote: { id, text_en, text_te, attribution } | null,
    dueTasks: [...], toPrepare: [periodKey] }
  ```
  `TeachingDay` is `{ date, weekday, timeZone, calendarDay, isTeachingDay, periods[],
cancelled[] }`. `phase` is one of `upcoming`, `starting_soon` (within 15 minutes),
  `in_progress`, `finished`, derived from the clock and never stored. Each period's
  `plan.offlineReady` is **always `false`** from the server: offline readiness is a
  device-local fact the client overlays from IndexedDB. `dueTasks` are incomplete tasks
  due on or before tomorrow, ordered `due_date.asc`, capped at 20. `toPrepare` lists
  tomorrow's period keys whose `plan` is `null`.
- **Quote selection.** Deterministic for the date —
  `Number(today.replaceAll('-','')) % rows.length` over up to 50 active quotes — so the
  board quote does not change on refresh.
- **Side effects.** None.

### `GET /api/schedule`

- **Purpose.** Resolved teaching days for a date range, for the planner.
- **Permission.** Owner, through RLS.
- **Query.** `DateRangeQuerySchema` — `from` and `to`, both required.
- **Response `200`.** `{ days: TeachingDay[], timezone }`.
- **Errors.** `400 validation_failed` with `fields.to` when `from > to`.
  `400 invalid_request` with `fields: { to: 'range must be 0 to 120 days' }` when the
  span is negative or exceeds 120 days — enforced inside `loadTeachingDays`.
- **Row caps.** 500 slots, 500 exceptions, 200 calendar days, 200 extra periods, 500
  lessons, regardless of range length: four parallel queries plus one, not four per day.

### `GET /api/slots`

- **Purpose.** The raw weekly pattern, for the timetable editor.
- **Permission.** Owner — `schedule_slots_select_own`.
- **Query.** None. Fixed `limit: 500`, ordered `weekday.asc,start_time.asc`.
- **Response `200`.** `{ slots: [{ id, weekday, start_time, end_time, class_id,
subject_id, period_label, room, active_from, active_until }] }`, with the times
  truncated from `HH:MM:SS` to `HH:MM`.

### `POST /api/slots`

- **Request body.** `CreateSlotSchema`: `{ weekday, startTime: 'HH:MM', endTime:
'HH:MM', classId: uuid, subjectId: uuid, periodLabel?: ≤40, room?: ≤40|null,
activeFrom?: date|null, activeUntil?: date|null }`, `.strict()`, refined so
  `startTime < endTime`.
- **Response `201`.** `{ slot: { … } }`.
- **Errors.** `409 already_exists` on `slots_no_duplicate` — one teacher cannot be in two
  places at the same moment on the same weekday.
- **Validation.** Three layers: the Zod regex on the time format, the Zod refinement on
  ordering, and `slots_time_order` plus `slots_active_order` in the database.

### `POST /api/slots/batch`

- **Request body.** `CreateSlotBatchSchema` takes one class, subject, start and
  end time, an effective date `activeFrom`, and one to seven distinct
  `weekdays`. Period label and room are optional.
- **Scope.** The authenticated session supplies the workspace and teacher.
  The Worker sends one insert under the caller's row-level security policies.
- **Response `201`.** `{ slots: [...] }`, one recurring slot for each selected
  weekday. Existing date exceptions and school holidays still apply.
- **Conflict `409`.** The insert rolls back as a whole. When the overlapping
  slots are still present, the response identifies their days and times.

### `DELETE /api/slots/:id`

- **Permission.** Owner — `schedule_slots_delete_own`.
- **Response `204`.** No body. Returns `204` whether or not a row matched.
- **Side effects.** Hard delete, cascading to `period_exceptions`. Lessons that
  referenced the resulting period key keep their `period_key` string, which no longer
  resolves.

### `POST /api/exceptions`

- **Purpose.** Cancel, move or replace one period on one date.
- **Permission.** Owner — `period_exceptions_insert_own`.
- **Request body.** `CreateExceptionSchema`: `{ slotId: uuid, originalDate: date, kind:
'cancelled'|'moved'|'replaced', movedToDate?: date|null, movedToStartTime?:
'HH:MM'|null, movedToEndTime?: 'HH:MM'|null, replacementSubjectId?: uuid|null, note?:
≤300|null }`, `.strict()`, with refinements requiring `movedToDate` for `moved` and
  `replacementSubjectId` for `replaced`.
- **Response `201`.** `{ exception: { id, slot_id, original_date, kind, moved_to_date,
note } }`.
- **Errors.** `409 already_exists` on `exceptions_unique (slot_id, original_date)`. The
  comment in the handler is explicit that surfacing this as a conflict lets the client
  offer "replace the existing change?" rather than silently stacking exceptions.
- **Validation.** The database adds `exceptions_cancel_clean`, which rejects a
  `cancelled` exception that also carries a destination — a rule Zod does **not** check,
  so such a request becomes a `500 internal_error` rather than a `400`.

### `DELETE /api/exceptions/:id`

- **Permission.** Owner.
- **Response `204`.** Always, whether or not a row matched.

### `GET /api/calendar`

- **Purpose.** Holidays, non-teaching days and events in a date range.
- **Permission.** Active member — `calendar_days_select`, so these are workspace-wide.
- **Query.** `DateRangeQuerySchema`.
- **Response `200`.** `{ days: [{ id, date, kind, label }] }`, ordered `date.asc`, capped
  at 200.

### `POST /api/calendar`

- **Permission.** **Super Admin** — `requireSuperAdmin`, then `calendar_days_admin_write`.
- **Request body.** `CreateCalendarDaySchema`: `{ date: 'YYYY-MM-DD', kind:
'holiday'|'non_teaching'|'event', label: 1–120 }`, `.strict()`.
- **Response `201`.** `{ day: { id, date, kind, label } }`.
- **Errors.** `403 forbidden` for a teacher. `409 already_exists` on
  `calendar_days_unique (workspace_id, date)` — one entry per date, so changing a day's
  kind requires deleting the old row, and **there is no delete endpoint for calendar
  days**.
- **Side effects.** Writes a `catalog.calendar_update` audit event with the date as
  `target_id` and `metadata.kind`. A `holiday` or `non_teaching` entry suppresses that
  day's periods for every teacher and causes the reminder sweep to skip it; an `event`
  does neither.

---

## 6. Lessons

Registered by `registerLessonRoutes` in
[worker/routes/lessons.ts](../worker/routes/lessons.ts).

### `GET /api/lessons`

- **Permission.** Owner by default; with `scope=shared` or `scope=all`, also lessons
  reachable through `lessons_select_shared` — that is, a lesson named by a `resources`
  row that has a `resource_shares` row.
- **Query.** `ListQuerySchema`; uses `subjectId`, `classId`, `termId`, `status`, `scope`,
  `search`, `limit`, `offset`. `scope=mine` (the default) adds
  `owner_id = auth.uid()`. `search` becomes a PostgREST `title=ilike.*<term>*`.
- **Response `200`.** `{ lessons: [{ id, title, subject_id, class_id, topic_id, term_id,
period_key, period_date, duration_minutes, status, version, updated_at }] }`, ordered
  `updated_at.desc`. **The `body` is not included** in the list projection.

### `GET /api/lessons/:id`

- **Permission.** Owner, or any active member if the lesson is shared.
- **Response `200`.** `{ lesson: { …, body, created_at, updated_at } }` — the full
  document including the `teacher_notes` and `assessment` sections.
- **Errors.** `404 not_found`. The handler's comment notes this is intentionally
  indistinguishable from "RLS hid it", so a `404` cannot be used to confirm that an id
  exists for someone else.

### `GET /api/lessons/:id/presentation`

- **Purpose.** The Class Mode payload.
- **Permission.** Owner, or any active member if shared.
- **Response `200`.** `{ presentation: { title, language, sections: [{ kind, label,
body, items, diagrams }] } }`.
- **Validation and guarantees.** The stored body is re-parsed with
  `LessonBodySchema.parse` (so a row that fails validation raises, rather than
  rendering wrongly), projected by `toPresentation`
  ([shared/present.ts](../shared/present.ts)) — which iterates
  `PRESENTABLE_SECTIONS`, derived by filtering out the sections marked `teacherOnly`
  (`assessment` and `teacher_notes`) — and then checked by `assertNoTeacherContent`,
  which walks the whole object and throws if any key named `answer`, `rationale`,
  `teacher_notes`, `teacherNotes` or `assessment` appears. Empty sections are dropped so
  the teacher does not page past blank slides.
- **Errors.** `409 lesson_not_approved` when the caller's own lesson is a draft or
  archived; a colleague's unapproved lesson is `404 not_found` (`app_shared_lesson`
  requires approval). `404 not_found` otherwise. A body that fails `LessonBodySchema` or
  the assertion surfaces as `500 internal_error`.

### `POST /api/lessons`

- **Request body.** `CreateLessonSchema`: `{ title: 1–200, subjectId: uuid, classId?:
uuid|null, topicId?: uuid|null, termId?: uuid|null, periodKey?: ≤120|null,
periodDate?: date|null, durationMinutes?: 5–240 (default 40), body: LessonBodySchema }`,
  `.strict()`.
- **Response `201`.** `{ lesson: { …LESSON_FIELDS } }`.
- **Side effects.** `status` is forced to `'draft'`; it is not accepted from the body.
  `version` starts at 0.
- **Errors.** `409 already_exists` when `periodKey` is already used by one of the
  caller's lessons (`lessons_period_unique`).
  `500 internal_error` when `periodKey` is supplied without `periodDate` — the
  `lessons_period_pair` CHECK rejects it and Zod does not, so this is a `500` rather
  than a `400`.
- **Validation.** `LessonBodySchema` validates the whole document: `version: 1`, a
  language, eight permitted section kinds each with a bilingual body, at most 30 items
  and 6 diagrams, an `origin` of `ai`/`teacher`/`ai_edited`, at most 20 sources and 10
  assumptions. The database re-checks the `jsonb` type, that `sections` is an object, and
  that `version` is `'1'`.
- **Idempotency.** Idempotent only when a `periodKey` is supplied; otherwise a repeat
  creates a second lesson.

### `PATCH /api/lessons/:id`

- **Purpose.** Save an edit, or approve or archive a lesson.
- **Permission.** Owner — `lessons_update_own`. Note that a _shared_ lesson is readable
  by other members but not writable: the update policy pins `owner_id = auth.uid()`.
- **Request body.** `UpdateLessonSchema`: `{ title?, body?, status?, topicId?,
periodKey?, periodDate?, durationMinutes?, expectedVersion: integer >= 0 }`,
  `.strict()`. `expectedVersion` is **required**.
- **Response `200`.** `{ lesson: { … } }` with the incremented `version`.
- **Errors.**
  - `400 invalid_request` when the patch would be empty.
  - `404 not_found` when the lesson does not exist for this caller.
  - `409 conflict` when it exists but at a different version — "That change conflicts
    with the current version. Reload and try again."
- **Concurrency.** The version check is in the `WHERE` clause
  (`['version','eq',input.expectedVersion]`), not a read followed by a write, so it
  cannot race. Only when zero rows are updated does the handler do a second read, to
  distinguish "gone" from "someone else saved first". The `lessons_version` trigger
  increments `version` on every update, so a code path that forgot to bump it could not
  defeat the check.
- **Side effects.** `updated_at` and `version` are set by triggers. Changing `status` to
  `'approved'` performs **no structural validation** — unlike quizzes, where approval is
  gated.

### `DELETE /api/lessons/:id`

- **Permission.** Owner.
- **Response `204`.** Always, whether or not a row matched. A second tap on a slow
  connection, or the offline queue replaying, is a no-op rather than a `404` about a
  lesson the teacher has already thrown away.
- **Side effects.** A **soft delete** (migration 0030). `app_trash_item` sets
  `deleted_at`; the row stays, invisible to every query, for 7 days and is then purged
  for good by the 15-minute cron. **No cascade fires** — the `resources`, `attachments`,
  `quizzes`, `class_logs` and `tasks` rows that reference the lesson are all left exactly
  as they are, because they are what a restore needs. The lesson's `period_key` slot is
  freed immediately, so a replacement can be written for the same period.
- **Storage.** Nothing is deleted from the bucket here. The attachment objects are
  removed at the end of the retention window, before the rows, by the purge — destroying
  the bytes now would mean a restored lesson came back listing files that no longer
  exist, a recovery that looks like it worked.
- **Recovery.** `GET /api/trash`, then `POST /api/trash/restore` (§3).

### `POST /api/lessons/:id/copy`

- **Purpose.** Copy a lesson to another class, term or period.
- **Permission.** Reads the source under RLS (so a shared lesson can be copied); the copy
  is created with the caller as `owner_id`.
- **Request body.** `CopyLessonSchema`: `{ targetClassId?: uuid|null, targetTermId?:
uuid|null, targetPeriodKey?: ≤120|null, targetPeriodDate?: date|null, newTitle?:
1–200 }`, `.strict()`.
- **Response `201`.** `{ lesson: { … } }`.
- **Side effects.** The copy's `subject_id`, `topic_id`, `duration_minutes` and `body`
  come from the source; `class_id` and `term_id` fall back to the source when the target
  is null; the title defaults to `"<source title> (copy)"`. **`status` is always
  `'draft'`**, even when the source was approved — the teacher is asked to re-approve for
  the new class rather than inheriting approval.
- **Errors.** `404 not_found` when the source is not visible.
  `409 already_exists` when `targetPeriodKey` is taken.

### `POST /api/carry-forward`

- **Purpose.** Record that a topic was not finished and where it is being picked up.
- **Permission.** Owner — `carry_forwards_insert_own` and
  `syllabus_topics_update_own`.
- **Request body.** `CarryForwardSchema`: `{ topicId: uuid, fromPeriodDate: date,
toPeriodDate: date, toPeriodKey: ≤120, reason: 'not_covered'|'ran_out_of_time'|
'class_cancelled'|'needs_revision', note?: ≤300 }`, `.strict()`.
- **Response `201`.** `{ carryForward: { id, topic_id, from_period_date, to_period_date,
to_period_key, reason, note } }`.
- **Side effects.** **Two writes.** The `carry_forwards` row, then
  `update syllabus_topics set status = 'needs_revision'` for that topic, so the syllabus
  view and the weekly review agree with the planner about what still needs teaching. The
  two are not in one transaction: if the second fails the first remains.
- **Errors.** `409 already_exists` on `carry_forward_unique (topic_id,
from_period_date)`.
  `500 internal_error` when `fromPeriodDate > toPeriodDate` — the `carry_forward_order`
  CHECK rejects it and Zod does not.
- **Idempotency.** Idempotent for the same topic and `fromPeriodDate`, by the unique
  constraint.

### `GET /api/carry-forward`

- **Purpose.** Open carry-forwards.
- **Permission.** Owner.
- **Query.** None. Fixed `limit: 100`, filtered `resolved_at is null`, ordered
  `to_period_date.asc`. Not paginated.
- **Response `200`.** `{ carryForwards: [{ id, topic_id, from_period_date,
to_period_date, to_period_key, reason, note, resolved_at }] }`.
- **Note.** No endpoint sets `resolved_at`, so a carry-forward cannot be closed through
  the API.

---

## 7. Quizzes and results

Registered by `registerQuizRoutes` in
[worker/routes/quizzes.ts](../worker/routes/quizzes.ts). The projector payload and the
answer key are **two endpoints**, not one payload with a flag, so "the projector got the
answers" cannot happen through a mis-set boolean.

### `GET /api/quizzes`

- **Permission.** Owner by default; shared quizzes are reachable via
  `quizzes_select_shared` with `scope=shared` or `scope=all`.
- **Query.** `ListQuerySchema`; uses `subjectId`, `classId`, `status`, `scope`, `limit`,
  `offset`. **`termId` and `search` are accepted and ignored here**, unlike on
  `/api/lessons`.
- **Response `200`.** `{ quizzes: [{ id, title, subject_id, class_id, topic_id, term_id,
lesson_id, status, version, updated_at }] }`, ordered `updated_at.desc`. No `body`.

### `GET /api/quizzes/:id`

- **Permission. Owner only.** The response contains the full `body`, which includes the
  answer key, so the handler filters on `owner_id` in addition to the workspace.
  Row-level security alone is _not_ sufficient here: `quizzes_select_shared` deliberately
  grants read access on a quiz that has been shared into the library, so without the
  owner filter, sharing a quiz would hand every colleague its answers and defeat the
  separate owner-only `/answers` endpoint. A colleague reading a shared quiz uses
  `/presentation`, which contains no answers.
  (`tests/integration/rls.test.ts` pins the policy behaviour that makes this necessary.)
- **Response `200`.** `{ quiz: { …QUIZ_FIELDS including body } }`.
- **Errors.** `404 not_found` — returned both when the quiz does not exist and when the
  caller is not its owner, so the response cannot be used to probe for ids.

### `GET /api/quizzes/:id/presentation`

- **Purpose.** The student-facing payload.
- **Permission.** Owner, or any active member if shared.
- **Response `200`.** `{ title, presentation: { language, instructions, questions: [{ id,
type, index, prompt, choices: [{ id, text }], diagrams, points, hasAnswer }] } }`.
- **Guarantees.** `toPresentationQuiz` has **no code path that copies
  `question.answer`** — the answer is read only to compute the `hasAnswer` boolean, so
  the UI knows whether to show a Reveal control. `assertNoTeacherContent` then walks the
  payload and throws if a key named `answer` or `rationale` appears anywhere.
- **Errors.** `409 quiz_not_approved` when the caller's own quiz is a draft or archived;
  a colleague's unapproved quiz is `404 not_found`. `404 not_found` otherwise;
  `500 internal_error` if the stored body fails `QuizBodySchema`.

### `GET /api/quizzes/:id/answers`

- **Purpose.** The teacher's reveal action.
- **Permission.** **Owner only**, enforced by an explicit `owner_id = auth.uid()` filter
  in the handler in addition to RLS. A quiz shared into the library is readable, but its
  answer key is not reachable here.
- **Response `200`.** `{ answers: [{ id, answer }] }`, where `answer` is the stored
  `QuizAnswer` (`choiceId`, `expected`, `rationale`, `criteria`) or `null`.
- **Errors.** `404 not_found` for a quiz the caller does not own.

### `POST /api/quizzes`

- **Request body.** `CreateQuizSchema`: `{ title: 1–200, subjectId: uuid, classId?,
topicId?, termId?, lessonId? (all uuid|null), body: QuizBodySchema }`, `.strict()`.
- **Response `201`.** `{ quiz: { … } }`.
- **Side effects.** `status` forced to `'draft'`.
- **Validation.** `QuizBodySchema` requires `version: 1`, a language, and 1–50
  questions, each with an id (1–64), a type from `multiple_choice`/`short_answer`/
  `oral`/`rubric`, a bilingual prompt, at most 6 choices and 2 diagrams, points 1–20, and
  an optional answer. The database re-checks the `jsonb` type, that `questions` is an
  array, and that `version` is `'1'`.

### `PATCH /api/quizzes/:id`

- **Purpose.** Save an edit, or approve or archive.
- **Permission.** Owner — `quizzes_update_own`.
- **Request body.** `UpdateQuizSchema`: `{ title?, body?, status?, expectedVersion:
integer >= 0 }`, `.strict()`.
- **Validation — the approval gate.** Whenever the **result** of the request is an
  approved quiz with questions not yet checked — approving it, or changing the body of an
  approved one — the handler runs `validateQuizForApproval`
  ([shared/quiz.ts](../shared/quiz.ts)) over the incoming body, or over the stored one if
  no body was sent. That checks for duplicate question ids, empty prompts,
  multiple-choice questions with fewer than two choices or duplicate choice ids or no
  marked answer or an answer that is not one of the choices, rubric questions with no
  criteria, and short-answer or oral questions with no expected answer. Problems are
  returned as `400 validation_failed` with `fields` keyed `question_0`, `question_1`, …
  (up to 10). Moving to draft or archived, and renaming, are never refused.
- **Response `200`.** `{ quiz: { … } }`.
- **Errors.** `400 invalid_request` on an empty patch. `409 conflict` when
  `expectedVersion` does not match — **and also when the quiz does not exist at all**,
  because unlike the lesson handler this one does not do the second read to distinguish
  the two cases. `404 not_found` can still arise from the approval path's own lookup.
- **Concurrency.** Same `WHERE`-clause version check and `quizzes_version` trigger as
  lessons.

### `DELETE /api/quizzes/:id`

- **Permission.** Owner.
- **Response `204`.** Always, whether or not a row matched.
- **Side effects.** A **soft delete** (migration 0030), through `app_trash_item`. No
  cascade fires: `quiz_results`, `quiz_question_results` and the `resources` rows naming
  the quiz all survive until the purge, 7 days later, on a quiz that by then has no
  results at all.
- **Errors.** `409 quiz_has_results` — **the one delete in the product that can be
  refused.** A quiz that has even one recorded `quiz_results` row cannot be trashed:

  > This quiz has recorded class results, so it is part of the term’s record. Archive it
  > instead — it stays out of your way and the results stay accurate.

  The reason is the term's record. Results are their own rows with their own policy, and
  they feed the weekly review, the term report's weighted average and the CSV export.
  Trash the quiz and every sitting still counts towards those numbers while its title can
  no longer be read, so the export prints a blank quiz name against a figure nobody can
  explain. A hard delete at least cascaded the results away honestly. The refusal points
  at `PATCH /api/quizzes/:id` with `status: 'archived'`, which does what the teacher
  wanted: the quiz leaves their lists and the results stay intact. Same reasoning as
  `classes` and `subjects` — where a downstream record exists, archiving is right and
  deleting is not.

- **Recovery.** `GET /api/trash`, then `POST /api/trash/restore` (§3).

### `POST /api/quiz-results`

- **Purpose.** Record a class-level result for a quiz on a date.
- **Permission.** Owner — the quiz is read under RLS, and `quiz_results_insert_own` pins
  the owner.
- **Request body.** `RecordQuizResultSchema`: `{ quizId: uuid, classId: uuid, termId?:
uuid|null, takenOn: date, result: QuizResultSchema }`, `.strict()`, where
  `QuizResultSchema` is `{ presentCount: 0–500, averagePercent?: 0–100|null,
questionCounts?: [{ questionId: 1–64, correctCount: 0–500, incorrectCount: 0–500 }]
(≤50), notes?: ≤5000 }`.
- **Validation.** `validateQuizResult` checks every `questionId` against the quiz's own
  questions and rejects any question whose `correctCount + incorrectCount` exceeds
  `presentCount`. Failures become `400 validation_failed` with fields keyed `result_0`,
  `result_1`, … (up to 10). This is what prevents a report later showing "30 of 25
  correct" and quietly undermining every other figure on the page.
- **Response `201`.** `{ resultId: "<uuid>" | null }`.
- **Side effects.** **Two inserts, not in one transaction.** The `quiz_results` row,
  then — only if `questionCounts` is non-empty — a batch insert into
  `quiz_question_results`. If the second fails, the result row remains without its
  per-question detail.
- **Errors.** `404 not_found` when the quiz is not visible.
  `409 already_exists` on `quiz_results_unique (quiz_id, class_id, taken_on)`, which also
  means a result cannot be corrected through this endpoint — there is no
  `PATCH /api/quiz-results/:id` and no delete.
- **Note.** `averagePercent: null` is stored as null, not zero, so "not recorded" stays
  visibly distinct from "zero".

### `GET /api/quiz-results`

- **Permission.** Owner — `quiz_results_select_own`.
- **Query.** `ListQuerySchema`; uses `classId`, `termId`, `limit`, `offset`.
- **Response `200`.** `{ results: [{ id, quiz_id, class_id, term_id, taken_on,
present_count, average_percent, notes }] }`, ordered `taken_on.desc`. The per-question
  counts are **not** included and no endpoint returns them.

---

## 8. Tasks, class logs and the weekly review

Registered by `registerWorkRoutes` in
[worker/routes/work.ts](../worker/routes/work.ts).

### `GET /api/tasks`

- **Permission.** Owner — `tasks_select_own`.
- **Query.** `ListQuerySchema`; uses `classId`, `limit`, `offset`.
- **Response `200`.** `{ tasks: [{ id, title, category, due_date, class_id, lesson_id,
notes, remind_at, reminder_sent_at, completed, completed_at, created_at }] }`, ordered
  `completed.asc,due_date.asc,created_at.desc` — so open tasks come first and the sort
  matches `tasks_owner_idx`.

### `POST /api/tasks`

- **Request body.** `CreateTaskSchema`: `{ title: 1–200, category?: 'worksheet_prep'|
'marking'|'school_event'|'meeting'|'follow_up'|'other' (default 'other'), dueDate?:
date|null, classId?: uuid|null, lessonId?: uuid|null, notes?: ≤5000, remindAt?:
ISO datetime|null (default null) }`, `.strict()`.
- **Response `201`.** `{ task: { … } }`.
- **Idempotency.** Not idempotent; no unique key.

### `PATCH /api/tasks/:id`

- **Request body.** `UpdateTaskSchema` — **hand-written, not**
  `CreateTaskSchema.partial()`: zod re-applies a field's `.default()` when it is
  omitted, which would make an update that only sends `{ completed: true }` also
  reset `category`, `dueDate`, `classId`, `lessonId`, `notes` and `remindAt` to their
  create-time defaults (found and fixed as part of migration 0036; see the comment
  in `shared/api.ts`). Every field is `.optional()` with no default, plus
  `completed?: boolean`; `.strict()`. There is no `reminderSentAt` field — the sweep
  is the only writer of that column, via `app_claim_task_reminder`.
- **Response `200`.** `{ task: { … } }`.
- **Errors.** `400 invalid_request` on an empty patch. `404 not_found` when no row
  matched.
- **Side effects.**
  - When `completed` is present the handler sets `completed_at` **in the same patch**
    — the current timestamp for `true`, `null` for `false` — because the
    `tasks_completed_pair` CHECK requires the two to agree and the caller is not
    trusted to send both. Completing a task (`completed: true`, with no `remindAt` in
    the same request) also clears `remind_at` and `reminder_sent_at`, so a reminder
    set before completion cannot resurface — firing for a stale time — if the task is
    later reopened.
  - When `remindAt` is present the handler also resets `reminder_sent_at` to `null`,
    so editing or clearing an already-fired reminder lets it fire again.
- **Idempotency.** Idempotent except that re-completing an already-complete task rewrites
  `completed_at`.

### `DELETE /api/tasks/:id`

- **Permission.** Owner. **Response `204`.** Hard delete.

### `GET /api/class-logs`

- **Permission.** Owner — `class_logs_select_own`. These are the most private rows in the
  system: `class_logs` has **no share policy at all**, so no `scope` value can expose
  another teacher's notes.
- **Query.** `ListQuerySchema`; uses `classId`, `subjectId`, `termId`, `limit`,
  `offset`.
- **Response `200`.** `{ logs: [{ id, class_id, subject_id, topic_id, term_id,
lesson_id, taught_on, what_was_taught, what_worked, common_mistakes, next_step,
created_at }] }`, ordered `taught_on.desc`.

### `POST /api/class-logs`

- **Request body.** `CreateClassLogSchema`: `{ classId: uuid, subjectId: uuid, topicId?,
termId?, lessonId? (uuid|null), taughtOn: date, whatWasTaught?, whatWorked?,
commonMistakes?, nextStep? (each ≤5000, default '') }`, `.strict()`.
- **Response `201`.** `{ log: { … } }`.
- **Idempotency.** Not idempotent; no unique key, so two logs for the same class and date
  are allowed.

### `GET /api/review`

- **Purpose.** The weekly review: syllabus coverage with denominators, quiz results in
  range, and factual suggestions each carrying the ids of the rows it was derived from.
- **Permission.** Owner, through RLS on all four source tables.
- **Query.** `DateRangeQuerySchema`.
- **Response `200`.**
  ```
  { range: { from, to },
    coverage: [{ subjectId, taught, total }],
    quizResults: [{ id, quiz_id, class_id, taken_on, present_count, average_percent }],
    logCount: number,
    suggestions: [{ kind, topicId, classId, reason, evidence: [{ type, id }] }],
    hasData: boolean }
  ```
- **Behaviour.** Four parallel reads — up to 500 topics (all, not range-limited), 300
  class logs in range, 300 quiz results in range, 200 open carry-forwards — aggregated in
  the Worker. `coverage` counts topics with `status = 'taught'` against the total per
  subject, so the denominator is shown rather than implied. Three suggestion kinds, all
  factual:
  - `carried_forward` — one per open carry-forward, evidence `{ type: 'carry_forward' }`.
  - `low_quiz_average` — when `average_percent` is non-null, below 60 and
    `present_count > 0`. The threshold is stated in the `reason` text rather than hidden.
  - `recurring_mistake` — a `common_mistakes` note grouped by topic and the first 60
    lowercased characters, reported only when it appears in **two or more** logs, with
    every contributing log id as evidence.
    `hasData` is stated plainly so the UI can say "no data yet" instead of "0%". Nothing
    here infers anything about teaching quality.
- **Side effects.** None.

---

## 9. AI assistant

Registered by `registerAiRoutes` in [worker/routes/ai.ts](../worker/routes/ai.ts).
**None of these endpoints writes a lesson or a quiz.** Generation returns a draft; the
teacher saves it through the ordinary endpoints. That is what makes "a teacher must
approve before use" structural rather than a flag.

Every generation endpoint, in order: validate the body → check `capabilities.ai` →
consume the `ai` rate limit → gather curriculum context **with the teacher's own
token** → reserve quota and check idempotency in Postgres → call the provider with a
45-second timeout → re-validate the JSON against the domain schemas → record the
outcome.

### `GET /api/ai/quota`

- **Purpose.** Today's usage, so the UI can show it before the teacher starts typing.
- **Permission.** Active member.
- **Response `200`, AI not configured.** `{ available: false, reason: 'not_configured',
quota: null }` — a normal `200`, not an error.
- **Response `200`, configured.** `{ available, reason: null, quota: { teacherUsed,
teacherLimit, workspaceUsed, workspaceLimit }, provider, model }`. Each limit is
  a number or `null` for no cap. `available` is true while every configured cap
  has room. The teacher limit incorporates any membership override.
- **Implementation note.** `readQuota` in
  [worker/ai/service.ts](../worker/ai/service.ts) reads through `serviceClient`, despite
  its doc comment saying it reads with the teacher's own token, and counts usage by
  fetching up to 1000 of the teacher's and 5000 of the workspace's `ai_usage` ids and
  taking `.length`. It is scoped to the caller's own workspace and user, so the result is
  correct; it is a row fetch where a count would do. The authoritative counting for a
  quota **decision** happens inside `app_ai_reserve`, not here.
- **Side effects.** None.

### Personal AI keys

- **Groq only (migration 0037).** NVIDIA used to be the second provider here,
  with its own trial-vs-production split and a verify step; Gemini replaced it
  in the chat picker and needs no personal key at all — it runs on the
  school's own shared `GEMINI_API_KEY` (§1, AI_PROVIDER.md), the same way
  generation already did. There is nothing left for a teacher to configure for
  Gemini.
- `GET /api/me/ai-key?provider=groq` reads the teacher's own Groq key hint and
  status (the query param accepts no other value). `POST /api/me/ai-key` saves
  an encrypted personal key, verified against Groq before it is stored.
  `DELETE` removes it.

### `GET /api/ai/chat/options`

- **Permission.** Active member.
- **Response.** `{ providers }` — whichever of `'groq'` and `'gemini'` are
  currently configured and switched on. The chatbot, Assistant and lesson
  editor use this response for their provider picker.
- **Request option.** Chat, generation, rewriting and translation accept
  `provider?: 'groq' | 'gemini'`. Omitting it follows the school provider.
  The selected provider participates in the request fingerprint.

### `POST /api/ai/generate`

- **Purpose.** Produce a lesson draft, a worksheet draft, a quiz draft, or an answer to a
  teaching question — selected by `mode`.
- **Permission.** Active member. Additionally, the subject, class and topic referenced
  must be visible to the caller under RLS, because `gatherContext` reads them with the
  teacher's token. A teacher therefore cannot generate "for" another teacher's class by
  passing its id.
- **Request body.** `AiGenerateSchema`: `{ mode: 'explain'|'quiz'|'worksheet'|
'translate'|'ask', subjectId: uuid, classId?: uuid|null, topicId?: uuid|null, topic?:
≤200, grade?: ≤20, objectives?: string[] (≤8, each ≤300), language: 'en'|'te'|'both',
durationMinutes?: 5–240 (default 40), context?: ≤4000, question?: ≤1000,
idempotencyKey: 8–128 }`, `.strict()`.
- **Responses `200`.**
  - `mode: 'explain'` or `'worksheet'` → `{ draft: { title, body: LessonBody },
replayed, quota }`.
  - `mode: 'quiz'` → `{ draft: { title, body: QuizBody }, replayed, quota }`.
  - `mode: 'ask'` → `{ answer: { answer: { en, te }, assumptions: [] }, replayed, quota }`
    — the validated bilingual answer is nested under `answer.answer`.
- **Errors.**
  - `503 feature_not_configured` — `capabilities.ai` false, `AI_ENABLED=false`, or
    `AI_PROVIDER` naming an unimplemented provider.
  - `429 rate_limited` — the general API write throttle was reached.
  - `404 not_found` — the subject, class or topic is not visible (`detail` distinguishes
    which, server-side only).
  - `400 validation_failed` with `fields.question` — `mode: 'ask'` with a blank
    `question`.
  - `400 invalid_request` — `mode: 'translate'` (use `/api/ai/translate`), or an
    `idempotencyKey` reused with a different request (`fields.idempotencyKey`).
  - `409 conflict` — the same key is already in flight.
  - `429 ai_quota_exhausted` — a configured teacher or school daily cap was reached.
  - `429 ai_busy` — the selected provider returned a rate limit and any applicable retry failed.
  - `504 ai_timeout` — the 45-second deadline passed.
  - `502 ai_invalid_output` — the response was not JSON, was truncated
    (`finishReason: MAX_TOKENS`), was blocked (`promptFeedback.blockReason` or
    `finishReason: SAFETY`), was empty, contained no recognisable sections, or failed the
    domain schemas.
  - `503 ai_unavailable` — any other provider failure.
- **Side effects.** Writes an `ai_requests` row (`pending`, then `ok` or `failed`) and an
  `ai_usage` row recording mode, model, status, latency and token counts — never prompt
  or lesson text. **Nothing is written to `lessons` or `quizzes`.**
- **Idempotency.** The core guarantee. The fingerprint hashed into `request_hash`
  excludes the key itself and includes mode, resolved subject name, grade, topic,
  joined objectives, language, duration, context and question — so a retry of the same
  form matches and a changed form does not. A replay returns the stored draft with
  `replayed: true` and spends no quota. A key reused with different content is refused
  rather than answered wrongly. A failure between the provider call and
  `app_ai_complete` leaves a `pending` row that blocks that key until `expires_at`
  (24 hours) — deliberately fail-closed.
- **Validation of the model's output.** The provider is constrained by
  `LESSON_RESPONSE_SCHEMA`, `QUIZ_RESPONSE_SCHEMA` or `ANSWER_RESPONSE_SCHEMA`
  ([worker/ai/schemas.ts](../worker/ai/schemas.ts)), but those are **not** the validation
  boundary. `buildLessonDraft` starts from `emptyLessonBody`, runs each returned section
  through `adoptSection` — `filterValidDiagrams` first, dropping any diagram whose
  arithmetic contradicts its own numbers or its caption, then
  `LessonSectionSchema.safeParse` with `origin: 'ai'` and a server-set `generatedAt` —
  fills omitted sections with `emptySection`, caps assumptions at 10, and derives
  `body.sources` from whether the teacher actually supplied text rather than from the
  model's `usedTeacherSource` claim. `buildQuizDraft` normalises ids, points and
  diagrams and then parses the whole body with `QuizBodySchema`. The title is taken from
  the model only if non-blank, truncated to 200 characters, and otherwise defaults to
  `'Untitled lesson'` or `'Untitled quiz'`.
- **Prompt safety.** Developer instructions go in `system`; everything a person typed is
  wrapped by `fence()` in [worker/ai/prompts.ts](../worker/ai/prompts.ts), whose marker
  contains a fresh `crypto.randomUUID()` slice so the text cannot close its own block.
  The real protection, as that file states, is that the provider has no authority: the
  interface in [worker/ai/provider.ts](../worker/ai/provider.ts) gives it no tools, no
  callbacks and no database access.

### `POST /api/ai/regenerate`

- **Purpose.** Rewrite exactly one section of an existing lesson.
- **Permission.** **Owner only** — the lesson is read with an explicit
  `owner_id = auth.uid()` filter, so a shared lesson cannot be regenerated by another
  teacher.
- **Request body.** `AiRegenerateSectionSchema`: `{ lessonId: uuid, section: one of the
eight `SECTION_KINDS`, language: 'en'|'te'|'both', instruction?: ≤500,
idempotencyKey: 8–128 }`, `.strict()`.
- **Response `200`.** `{ section: LessonSection, assumptions: string[], replayed, quota }`.
- **The preservation guarantee.** The handler returns **one section object**. The other
  sections are never in the response and are never written, so regenerating `practice`
  preserves teacher edits elsewhere structurally rather than by a merge rule. The
  returned section carries `origin: 'ai'`, `revision: 0` and a server-set
  `generatedAt`; `replaceSection` in [shared/lesson.ts](../shared/lesson.ts) is what
  increments the revision when the client saves it.
- **Context sent to the provider.** `summariseOtherSections` builds a digest of the other
  sections so the new one stays consistent — and **excludes every section marked
  `teacherOnly`**, so `assessment` and `teacher_notes` are never sent to the provider.
  Each remaining section contributes at most 600 characters, the whole digest at most 4000.
- **Errors.** As `POST /api/ai/generate`, plus `404 not_found` when the lesson is not the
  caller's. `500 internal_error` if the stored body fails `LessonBodySchema`
  (`parseLessonBody`).
- **Idempotency.** The fingerprint is `{ lessonId, section, language, instruction,
revision }`, where `revision` is the section's current revision — so "regenerate
  again" after an edit is a genuinely different request rather than a replay.
- **Side effects.** `ai_requests` and `ai_usage` only. The lesson is not modified.

### `POST /api/ai/translate`

- **Purpose.** Translate a passage between English and Telugu.
- **Permission.** Active member. No curriculum row is read, so no RLS check applies
  beyond membership.
- **Request body.** `AiTranslateSchema`: `{ text: 1–4000, from: 'en'|'te', to:
'en'|'te', idempotencyKey: 8–128 }`, `.strict()`. Note `from` and `to` exclude `both`.
- **Response `200`.** `{ translated: string, notes: string[], replayed, quota }`.
- **Validation.** The handler rejects `from === to` with `400 validation_failed` and
  `fields.to`. The response validator requires `translated` to be a non-empty string,
  otherwise `502 ai_invalid_output`. Temperature is 0.1 — translation should be
  reproducible, not creative.
- **Errors.** As `POST /api/ai/generate`, minus the context-gathering `404`s.
- **Idempotency.** Fingerprint `{ text, from, to }`.

---

## 10. Resources, sharing and attachments

Registered by `registerResourceRoutes` in
[worker/routes/resources.ts](../worker/routes/resources.ts).

### `GET /api/resources`

- **Purpose.** The library: the caller's own resources plus every explicitly shared one.
- **Permission.** Owner by default; with `scope=shared` or `scope=all`, also rows
  reachable through `resources_select_shared`, which requires a matching
  `resource_shares` row.
- **Query.** `ListQuerySchema`; uses `subjectId`, `grade`, `language`, `search`, `scope`,
  `limit`, `offset`.
- **Response `200`.** `{ resources: [{ id, kind, title, url, lesson_id, quiz_id,
attachment_id, subject_id, grade, language, notes, owner_id, updated_at, shared,
mine }] }`, ordered `updated_at.desc`. `shared` and `mine` are computed in the Worker:
  `shared` from a second query reading up to 500 `resource_shares` rows for the
  workspace, `mine` from `owner_id === caller`.

### `POST /api/resources/link`

- **Purpose.** Save an external link into the library.
- **Permission.** Active member; the row is owned by the caller.
- **Request body.** `CreateResourceLinkSchema`: `{ title: 1–200, url: url (≤2000),
subjectId?: uuid|null, grade?: ≤20, language?: 'en'|'te'|'both' (default 'en'),
notes?: ≤5000 }`, `.strict()`.
- **Validation.** Beyond Zod's `.url()`, the handler re-parses the URL and accepts only
  `http:` or `https:`, with `400 validation_failed` and `fields.url` otherwise. A stored
  link is rendered as an anchor, so `javascript:` and `data:` URLs are rejected here
  rather than relied upon to be inert in the client. The stored value is
  `parsed.toString()`, i.e. the normalised form.
- **Response `201`.** `{ resource: { … } }` with `kind: 'link'`.
- **Idempotency.** Not idempotent.

### `POST /api/resources/publish`

- **Purpose.** Publish an approved lesson or quiz into the library as a resource.
- **Permission.** **Owner only** — the source is read with an explicit
  `owner_id = auth.uid()` filter.
- **Request body.** An inline `.strict()` schema (declared in the handler, not in
  `shared/api.ts`): `{ kind: 'lesson'|'quiz'|'worksheet', id: uuid, title: 1–200 }`.
- **Validation.** Only `approved` material may enter the library; a `draft` or
  `archived` source is a `409 conflict` with `detail: 'approve the material before
publishing it'`. `kind: 'quiz'` reads `quizzes`; `lesson` and `worksheet` both read
  `lessons`.
- **Response `201`.** `{ resource: { … } }`. `subject_id` is copied from the source;
  `quiz_id` or `lesson_id` is set according to the kind, satisfying the
  `resources_target` CHECK.
- **Errors.** `404 not_found` when the source is not the caller's.
- **Idempotency.** Not idempotent — publishing the same lesson twice creates two
  resources, since there is no unique constraint on `(lesson_id, owner_id)`. The quiz
  editor's **Publish to library** looks for an existing entry first.

### `POST /api/resources/:id/share`

- **Purpose.** Share one of the caller's resources with the whole workspace.
- **Permission.** **Owner only.** The handler reads the resource with
  `owner_id = auth.uid()` to turn a failure into a clean `404` rather than an opaque
  policy violation, and `resource_shares_insert` independently requires
  `shared_by = auth.uid()` **and** that the named resource is owned by the caller in the
  same workspace.
- **Path.** `id` — the **resource** id.
- **Request body.** `ShareResourceSchema.partial().strict()` — so a JSON body is
  **required** (an absent or non-JSON body is `415 unsupported_media_type`) but every
  field is optional and **the parsed result is discarded**: `resourceType`, `resourceId`
  and `shareWith` are not read. `{}` is the correct body.
- **Response `201`.** `{ "shared": true }`.
- **Errors.** `404 not_found` when the resource is not the caller's.
  `409 lesson_not_approved` or `quiz_not_approved` when the lesson or quiz behind it is
  no longer approved. `409 already_exists` on `resource_shares_unique (resource_id)` — a resource is shared at
  most once.
- **Side effects.** Writes a `resource.share` audit event with the resource id as
  `target_id`. The share makes the `resources` row readable to every active member, and
  makes the named lesson or quiz readable, sanitised, through `app_shared_lesson` /
  `app_shared_quiz`. Both the entry and the content are hidden from colleagues while the
  material is not approved. **It grants nothing else**: `class_logs`, `quiz_results` and
  `attachments` have no share policy at all, so there is no implementation for "sharing a
  lesson leaked the class notes" to go wrong in.
- **Idempotency.** Not idempotent — a repeat is a `409`.

### `DELETE /api/resources/:id/share`

- **Purpose.** Stop sharing.
- **Permission.** Owner of the share — filtered on `shared_by = auth.uid()`, matching
  `resource_shares_delete`.
- **Response `204`.** Always, whether or not a share existed.
- **Side effects.** Writes a `resource.unshare` audit event **unconditionally**, even
  when no row was deleted.
- **Idempotency.** Idempotent in effect.

### `POST /api/attachments/upload-url`

- **Purpose.** Issue a one-off signed upload URL for a private attachment.
- **Permission.** Active member; the row and the storage prefix are both pinned to the
  caller.
- **Rate limit.** Additionally consumes the `upload` bucket — 12 per 300 s.
- **Request body.** `RequestUploadSchema`, declared inline in the handler: `{ fileName:
1–255, contentType: one of 'application/pdf'|'image/png'|'image/jpeg'|'image/webp',
sizeBytes: 1–5 242 880, lessonId?: uuid|null }`, `.strict()`.
- **Validation and path construction.** The content type and size are checked against
  the allowlist and `LIMITS.attachmentBytes` **before** the URL is issued, and the bucket
  enforces both again. The attachment row is created **first**, with an id the Worker
  minted, so the storage key is `${workspaceId}/${ownerId}/${attachmentId}` — three
  server-generated uuids, matching the `storage_path` regex CHECK. A user-supplied
  filename never enters a path; `original_name` is stored for display with `/` and `\`
  replaced by `_` and truncated to 255 characters.
- **Quota.** The handler counts the caller's existing attachments and refuses with
  `413 payload_too_large` and `detail: 'attachment quota reached'` at
  `LIMITS.attachmentsPerLesson * 50` — that is, 500 attachments per owner. (The constant
  is named per-lesson; it is applied here as a per-owner ceiling.)
- **Response `201`.** `{ attachmentId, uploadUrl, token, expiresInSeconds: 300 }`. The
  signing call is a Storage API call made with the **service-role key**, not a PostgREST
  RPC.
- **Errors.** `503 upstream_unavailable` when Storage signing fails — and in that case
  the metadata row is **deleted again**, so a failed upload does not leave a phantom
  attachment pointing at nothing.
- **Idempotency.** Not idempotent: each call mints a new attachment id and a new row.

### `GET /api/attachments/:id/url`

- **Purpose.** A short-lived signed download URL.
- **Permission.** **Owner only** — filtered on both `workspace_id` and
  `owner_id = auth.uid()`, matching the storage policies, which additionally re-derive
  the owner from the object path's second segment and compare it with `auth.uid()`, so
  possession of a path is not authority.
- **Response `200`.** `{ url, contentType, expiresInSeconds: 300 }`.
- **Errors.** `404 not_found` when the attachment is not the caller's.
  `503 upstream_unavailable` when signing fails.
- **Side effects.** None in the database.

### `DELETE /api/attachments/:id`

- **Permission.** Owner — filtered on `owner_id = auth.uid()` (note: **not** on
  `workspace_id`, unlike the read; the owner filter is sufficient).
- **Response `204`.**
- **Order of operations.** The storage object is removed **first**; only then is the
  metadata row deleted. A storage failure other than `404` raises
  `503 upstream_unavailable` and leaves the row, so the orphan is visible and the
  operation retryable, rather than leaving an unreferenced private file with no record of
  it.
- **Errors.** `404 not_found` on a second call, since the row is gone.
- **Note.** `resources.attachment_id` has no foreign key, so a `resources` row of kind
  `file` can survive its attachment being deleted.

---

## 11. Super Admin

Registered by `registerAdminRoutes` in
[worker/routes/admin.ts](../worker/routes/admin.ts). **Every endpoint in this section
requires the Super Admin role**, checked by `requireSuperAdmin(ctx.principal)` as the
first statement of each handler, which throws `403 forbidden` otherwise. Every path under
`/api/admin/` also uses the `admin` rate-limit bucket (30 per 60 s).

This is the only module that uses the service role for **writes**, because `memberships`
has no RLS write policy at all — leaving that table read-only to every user token means
role escalation has no SQL path. Each handler scopes every query by the caller's **own**
workspace id, never one from the request, so a Super Admin of one school cannot touch
another.

### `GET /api/admin/teachers`

- **Purpose.** The roster.
- **Permission.** Super Admin.
- **Client.** `userClient`, not the service role: `memberships_select_admin` already
  scopes the read correctly, so elevated rights are not needed for it.
- **Response `200`.** `{ teachers: [{ id, user_id, invited_email, role, status,
invited_at, activated_at, suspended_at, suspended_reason }] }`, ordered
  `invited_at.desc`, capped at 200. Not paginated.

### `POST /api/admin/invites`

- **Purpose.** Create a membership row for a new teacher and ask Supabase Auth to send an
  invitation email.
- **Permission.** Super Admin. Consumes the `admin` bucket **twice** (once by
  `limitFor`, once explicitly).
- **Client.** `serviceClient` — `memberships` has no insert policy.
- **Request body.** `InviteTeacherSchema`: `{ email: lowercased, valid email, ≤254,
displayName: 1–120 }`, `.strict()`.
- **Response `201`.** `{ invite: { id, invited_email, role, status, invited_at },
emailSent: boolean, nextStep: string }`.
- **Errors.** `409 already_exists` when an invitation for that address already exists in
  this workspace. Note the pre-check filters on `invited_email`, so an address belonging
  to an **already-claimed** membership (where `invited_email` has been nulled) is not
  caught here and would instead fail on `memberships_unique_user` or create a second row
  for the same person under a different address.
- **Side effects.**
  - The membership row is created with `role: 'teacher'` and `status: 'invited'`. The
    role is not accepted from the body; **there is no endpoint that creates a Super
    Admin** — that is [scripts/bootstrap-super-admin.mjs](../scripts/bootstrap-super-admin.mjs).
  - `POST <SUPABASE_URL>/auth/v1/invite` is attempted with a 10-second timeout. A free
    project has a low built-in email quota and may have no custom SMTP, so **a failure
    here is expected and is not treated as the invitation failing** — the membership row
    is what matters. `emailSent` reports honestly and `nextStep` carries the
    owner-assisted instructions rather than claiming an email is on its way.
  - A `teacher.invite` audit event is written with `metadata.status` as `email_sent` or
    `email_unavailable`. **The email address itself is not recorded in the metadata**;
    the membership row holds it and the audit entry points at that row.
  - The teacher stays `invited` until they open the emailed link. Confirming the address
    fires `app_handle_new_user`, which claims the invitation (migration `0039`).
- **Idempotency.** Not idempotent — a repeat is a `409`.

### `DELETE /api/admin/invites/:id`

- **Purpose.** Revoke an outstanding invitation.
- **Permission.** Super Admin. **Client.** `serviceClient`.
- **Path.** `id` — the **membership** id.
- **Response `200`.** `{ "revoked": true }` — note `200` with a body, not `204`.
- **Errors.** `404 not_found` when no such membership exists in this workspace.
  `409 conflict` with `detail: 'only an outstanding invite can be revoked'` when the
  status is not `invited` — an active teacher is suspended instead, which is a different,
  reversible action.
- **Side effects.** Hard-deletes the membership row and writes a
  `teacher.invite_revoke` audit event.

### `PATCH /api/admin/teachers/:id/status`

- **Purpose.** Suspend or reactivate a membership.
- **Permission.** Super Admin. Consumes the `admin` bucket twice. **Client.**
  `serviceClient`.
- **Path.** `id` — the membership id.
- **Request body.** `SetMembershipStatusSchema`: `{ status: 'invited'|'active'|
'suspended', reason?: ≤300 }`, `.strict()`. Note `invited` is accepted by the schema,
  which would move an active membership back to `invited` — and the
  `memberships_active_has_user` CHECK does not prevent it.
- **Response `200`.** `{ teacher: { id, user_id, role, status, suspended_at } }`.
- **Guards, both returning `403 forbidden`.**
  - A Super Admin cannot set their **own** membership to anything other than `active`,
    so they cannot lock themselves out.
  - The **last active Super Admin** cannot be suspended: the handler counts active
    Super Admins and refuses when there is one or fewer.
- **Errors.** `404 not_found` when the membership is not in this workspace.
- **Side effects.** For `suspended`, sets `suspended_at` and `suspended_reason`. For
  anything else, clears both; for `active`, also sets `activated_at`. Writes a
  `teacher.suspend` or `teacher.reactivate` audit event with `from`, `to` and `reason`.
  **The effect is immediate**: every RLS policy re-evaluates
  `app_is_active_member` on the suspended user's very next request, so no session
  invalidation is required. The reminder sweep also stops sending to them, because it
  joins on `status = 'active'`.
- **Idempotency.** Idempotent in effect, though `suspended_at` and `activated_at` are
  rewritten on each call.

### `POST /api/admin/teachers/:id/reset-password`

- **Purpose.** Send a password-reset email to a teacher who is locked out
  entirely — no active session on any device, nobody to ask but the office.
  The counterpart to `sendPasswordResetEmail` in `src/lib/auth.ts`, which only
  a SIGNED-IN teacher can reach from their own Settings.
- **Permission.** Administrator for a `teacher` target; Super Admin if the
  target holds `admin` or `super_admin` — the same split `PATCH
/api/admin/teachers/:id/status` uses, for the same reason: an administrator
  may help a teacher who is locked out, not reset a colleague administrator's
  or the owner's password. Consumes the `admin` bucket. **Client.**
  `serviceClient`, because the teacher's email is read from `auth.users` via
  GoTrue's admin endpoint — `memberships.invited_email` is nulled the moment an
  invitation is accepted (`app_claim_invitation`, migration 0008), precisely so
  an accepted roster cannot leak staff addresses by itself.
- **Path.** `id` — the membership id.
- **Request body.** None.
- **Response `200`.** `{ emailSent: boolean, nextStep: string }`. Honest about
  delivery, like the invite route: a free project's email quota or a missing
  SMTP config is reported in `nextStep` rather than hidden behind a claimed
  success.
- **Errors.** `404 not_found` when the membership is not in this workspace.
  `400 invalid_request` when the membership has no `user_id` yet — the invitation was
  never confirmed; revoke it and invite again.
  `500 internal_error` if the teacher's email cannot be resolved from
  `auth.users` at all.
- **Side effects.** Writes a `teacher.reset_password` audit event. The email
  address itself is never recorded in `metadata`, as with the invite route —
  the audit entry points at the membership row, which holds the account.

### `GET /api/admin/settings`

- **Permission.** Super Admin. **Client.** `userClient` — `workspaces_select` suffices.
- **Response `200`.** `{ settings: { id, name, timezone, teaching_days,
default_language, ai_per_teacher_per_day, ai_per_workspace_per_day } }`.
- **Errors.** `404 not_found` if the workspace row is missing.

### `PATCH /api/admin/settings`

- **Purpose.** Change the school's name, timezone, teaching days, default language and AI
  quotas.
- **Permission.** Super Admin. Consumes the `admin` bucket twice. **Client.**
  `userClient` — `workspaces_update` requires `app_is_super_admin(id)`, so the policy is
  the real boundary here, not the service role.
- **Request body.** `UpdateSchoolSettingsSchema`: `{ name?: 1–120, timezone?: ≤64,
teachingDays?: weekday[] (≤7), aiPerTeacherPerDay?: 0–500|null, aiPerWorkspacePerDay?:
0–2000|null, defaultLanguage?: 'en'|'te'|'both' }`, `.strict()`.
- **Validation.** `timezone` is proven to work by constructing
  `new Intl.DateTimeFormat('en', { timeZone: input.timezone })`; a failure is
  `400 validation_failed` with `fields.timezone: 'Not a recognised timezone name.'`. An
  invalid zone would make every date calculation wrong, so it is not trusted from a text
  field. The two quota bounds are enforced by Zod and again by the `workspaces` CHECK
  constraints — **nothing can raise a limit above 500 and 2000**, and there is no billing
  path anywhere in the repository.
- **Response `200`.** `{ settings: { … } }`.
- **Errors.** `400 invalid_request` on an empty patch.
- **Side effects.** Writes `school.ai_limits_update` when either quota field is present,
  otherwise `school.settings_update`, with `metadata.field` listing the changed column
  names and `metadata.count`.
- **Note.** The Worker's own `SCHOOL_TIMEZONE` var, not this column, is what
  `GET /api/today` and the AI quota date use. The stored `timezone` is what the
  **reminder sweep** reads. Changing it here therefore moves reminders but not the Today
  screen's notion of today.

### `GET /api/admin/audit`

- **Purpose.** The administrative trail.
- **Permission.** Super Admin. **Client.** `userClient` — `audit_select_admin` is the
  only policy on the table, and there is no insert, update or delete policy at all, so an
  actor cannot forge or erase their own entry.
- **Response `200`.** `{ events: [{ id, actor_id, action, target_type, target_id,
outcome, metadata, created_at }] }`, ordered `created_at.desc`, capped at 200. Not
  paginated and not filterable.

### `GET /api/admin/usage`

- **Purpose.** Aggregate AI usage.
- **Permission.** Super Admin. **Client.** `userClient` — `ai_usage_select_admin`.
- **Response `200`.** `{ totalCalls, byDay: [{ date, count }], byTeacher: [{ userId,
count }] }`.
- **Behaviour.** Reads up to 2000 `ai_usage` rows ordered `used_on.desc` and counts them
  in the Worker. Only `user_id`, `used_on` and `status` are selected; no content. Note
  that the doc comment says "the last 30 days" but **no date filter is applied** — the
  window is whatever the 2000-row cap covers. `status` is selected but not used, so
  failed calls are counted alongside successful ones.

---

## 12. Import and export

Registered by `registerImportRoutes` in
[worker/routes/imports.ts](../worker/routes/imports.ts). The import is preview-then-commit:
the file is parsed once, stored server-side, and the commit names that preview by id, so
the rows the teacher approved are exactly the rows that get written and a second upload
cannot be swapped in between the two steps.

### `GET /api/imports/timetable/template`

- **Purpose.** The blank import template, so a teacher starts from the right columns.
- **Permission.** Active member. No row is read, so no RLS check beyond membership.
- **Response `200`.** An `.xlsx` file built by `toXlsx`, with
  `content-type: application/vnd.openxmlformats-officedocument.spreadsheetml.sheet` and
  `content-disposition: attachment; filename="lessonwell-timetable-template.xlsx"`. The
  filename is built from an allowlist of characters by `attachmentDisposition`, so it
  cannot carry a header injection or a path.
- **Content.** Header `Day, Start, End, Subject, Grade, Section, Period, Room` plus three
  example rows. Every cell is written as an inline string, so a value like `007` does not
  become `7` on a round trip.
- **Side effects.** None. The response is generated entirely in the Worker.

### `POST /api/imports/timetable/preview`

- **Purpose.** Parse, validate and stage a timetable file. **Writes nothing to the
  timetable.**
- **Permission.** Active member; the preview row is owned by the caller.
- **Rate limit.** Additionally consumes the `upload` bucket — 12 per 300 s.
- **Request body.** The **raw file bytes**, not JSON. The format is chosen from
  `content-type`: a type containing `text/csv` goes to `readCsv`; one containing
  `spreadsheetml` or `octet-stream` goes to `readXlsx`; anything else is
  `415 unsupported_media_type`.
- **Validation.** Size is checked twice — declared `content-length`, then actual byte
  length — against `LIMITS.importFileBytes` (2 MiB). `readXlsx`
  ([worker/sheets/read.ts](../worker/sheets/read.ts)) then applies the hostile-file
  guards described in [docs/ARCHITECTURE.md](ARCHITECTURE.md) §9.7. The header must
  contain `day`, `start`, `end`, `subject` and `grade`, matched **case-insensitively
  after lowercasing**; missing columns are `400 validation_failed` with
  `fields.header` naming them. Each of at most `LIMITS.importRows` (2000) data rows is
  then checked: the day against a table of aliases (`mon`, `monday`, `tues`, `weds`,
  `thur`, …), the times normalised from `9:05`, `09:05` or `09:05:00` and validated by
  `isLocalTime`, `start < end`, subject and grade non-empty, and the row's natural key
  `weekday|startTime|subject|grade|section` against both the rest of the file and the
  caller's existing slots.
- **Response `200`.**
  ```
  { previewId, rows: [{ row, valid, errors[], data: { weekday, startTime, endTime,
      subject, grade, section, periodLabel, room }, willCreate[], duplicate }],
    summary: { total, valid, duplicates, errors }, expiresInSeconds: 3600 }
  ```
  `row` is the spreadsheet row number (`index + 2`, because row 1 is the header and
  spreadsheets count from 1). `willCreate` states in plain words what committing the row
  would create — a new subject, a class, a timetable period — so nothing is written
  before the teacher has seen it. `valid` is true only when there are no errors **and**
  the row is not a duplicate.
- **Errors.** `413 payload_too_large`; `415 unsupported_media_type`;
  `400 validation_failed` for a missing header column;
  `400 invalid_request` for an unreadable spreadsheet, too many zip entries, or no first
  worksheet.
- **Side effects.** One `import_previews` row with `kind: 'timetable'`, expiring after
  one hour (`expires_at` default) and swept by `app_prune_ephemeral`.
- **Idempotency.** Not idempotent: each upload creates a new preview row. Previews are not
  deduplicated or limited in number beyond the rate limit.

### `POST /api/imports/timetable/commit`

- **Purpose.** Write the rows the teacher approved.
- **Permission.** Active member; the preview is read with explicit `workspace_id` and
  `owner_id` filters as well as RLS, and every row is written with the caller as owner.
- **Request body.** `ImportCommitSchema`: `{ previewId: uuid, acceptRows: number[] (each
0–2000, at most 2000 entries) }`, `.strict()`.
- **Response `200`.** `{ createdSubjects, createdClasses, createdSlots, skipped,
requested }`.
- **Behaviour.** Only rows whose number is in `acceptRows` **and** whose `valid` flag is
  true are imported. The existing-state context is **re-read** rather than trusted from
  the preview, because the teacher may have added a subject manually in between. Then,
  per row, resolve-or-create in a fixed order — subject, then class, then slot — because
  a slot cannot be written before its class and a class not before its subject. A new
  subject gets `visibility: 'private'`, the caller as owner, and a code slugged from the
  name (`[^a-z0-9]+` → `-`, trimmed, truncated to 40). A new class is named
  `"Grade <grade> <section> <subject>"`, truncated to 80.
- **Errors.** `404 not_found` with `detail: 'preview expired or not found'`.
  `400 invalid_request` when the preview's `kind` is not `timetable`.
- **Idempotency.** Two mechanisms. The slot insert is wrapped in a `try`/`catch`: an
  `already_exists` (the `slots_no_duplicate` constraint) increments `skipped` and
  continues, so a concurrent commit of the same preview cannot duplicate a period. And
  the preview row is **deleted** after the commit, so an accidental double-click cannot
  replay it — a second call returns `404`. Note that only the _slot_ insert is guarded
  this way: a `409` on a subject-code collision or a class insert propagates as
  `409 already_exists` and aborts the remainder of the commit, leaving the rows written
  so far in place (there is no enclosing transaction).
- **Side effects.** Writes `subjects`, `classes` and `schedule_slots` rows, deletes the
  preview, and logs `code: 'import.timetable'` with the created and skipped counts. **No
  audit event** is written.

### `GET /api/exports/timetable`

- **Purpose.** Export the timetable as `.xlsx`.
- **Permission.** Owner, through RLS on `schedule_slots`, `classes` and `subjects`.
- **Response `200`.** An `.xlsx` attachment named `lessonwell-timetable.xlsx`.
- **Content.** The column order matches the import template **exactly**, so an export can
  be edited and imported straight back. Up to 500 slots, 300 classes and 300 subjects are
  read; rows are ordered `weekday.asc,start_time.asc` by PostgREST and then re-sorted in
  the Worker by `WEEKDAYS.indexOf` — which, being a stable sort on the weekday alone,
  preserves the start-time order within each day.
- **Safety.** Every cell passes through `escapeForSpreadsheet`, which prefixes a value
  beginning `=`, `+`, `-`, `@`, tab or carriage return with a single quote, so a lesson
  title containing `=HYPERLINK(...)` is not executed when the file is opened.

### `GET /api/exports/results`

- **Purpose.** Export class-level results for a date range as CSV.
- **Permission.** Owner, through RLS.
- **Query.** `DateRangeQuerySchema`.
- **Response `200`.** `content-type: text/csv; charset=utf-8`,
  `content-disposition: attachment; filename="results-<from>-to-<to>.csv"` (sanitised by
  `attachmentDisposition`, so the hyphens survive and anything else becomes `_`).
- **Content.** Header `Date, Quiz, Grade, Section, Pupils present, Class average %,
Notes`. Up to 500 results in range, with quiz titles and class details resolved from
  500 quizzes and 300 classes. A null `average_percent` is written as **blank, not 0**, so
  missing data stays visibly missing. The file begins with a UTF-8 BOM so Excel opens
  Telugu text correctly rather than as mojibake, lines are CRLF-terminated, and every
  cell is both formula-escaped and quoted when it contains a comma, quote or newline.
- **Errors.** `400 validation_failed` with `fields.to` when `from > to`.

---

## Importing a syllabus

[worker/routes/syllabus-import.ts](../worker/routes/syllabus-import.ts). The same
preview-then-commit shape as the timetable importer, deliberately, so a teacher who has
learned one importer has not got a second to learn. It exists because the "Add a topic"
dialog adds exactly one topic, and a school teaching classes 1 to 10 across six subjects
at roughly thirty topics each is on the order of 1,800 dialogs — per teacher, because
topics are owner-scoped.

### `GET /api/imports/syllabus/template`

- **Purpose.** The blank template, so a teacher starts from the right columns.
- **Permission.** Active member. No row is read.
- **Response `200`.** An `.xlsx` file, `content-disposition: attachment;
filename="lessonwell-syllabus-template.xlsx"`.
- **Content.** Header `Subject, Grade, Unit, Topic, Topic (Telugu), Objectives, Order`
  plus three example rows.

### `POST /api/imports/syllabus/preview`

- **Purpose.** Parse, validate and stage. **Writes nothing to the syllabus.**
- **Permission.** Active member; the preview row is owned by the caller.
- **Rate limit.** Consumes the `upload` bucket — 12 per 300 s.
- **Request body.** The raw file bytes, as for the timetable. Size is checked twice,
  against `LIMITS.importFileBytes` (2 MiB).
- **Columns.** Only `subject` and `topic` are required; the rest are optional. The header
  is read from `SheetTable.header`, which the reader has already lowercased and trimmed.
- **Validation, per row.**
  - **A missing subject is an error, not something to create.** This is the one place
    this importer is deliberately stricter than the timetable one, which resolve-or-creates
    subjects. A timetable names a subject the school already teaches; a syllabus
    spreadsheet with a typo would otherwise quietly create "Mathmatics" beside
    "Mathematics" and split a teacher's coverage figure in two.
  - A grade outside `GRADES` (1 to 10) is an error. Accepting it would attach the topic
    to no class and leave the teacher unable to find it anywhere.
  - A grade with no matching class is a **warning**: the topic covers the whole subject.
  - `Objectives` is one cell holding a list, split on newlines and semicolons, capped at
    ten by `topics_objectives_bounded`.
  - `Order` must be 0 to 999; blank falls back to the row's position in the file.
  - Rows are reported by their **spreadsheet** number — row 1 is the header, so the first
    topic is row 2.
- **Duplicates.** A topic's identity is **subject + class + unit + title**, lower-cased
  (`topicKey`). Class and unit are part of it deliberately: a teacher who takes
  Mathematics for class 6 and class 7 teaches "Fractions" to both, and "Revision" closes
  several units of one subject. Keying on subject and title alone refuses a real
  syllabus. The existing topics are read **paged**, because a single `limit` below
  `LIMITS.importRows` silently truncates the set and re-imports everything past the first
  page.
- **Response `200`.** `{ previewId, rows, summary: { total, valid, duplicates, errors },
expiresInSeconds: 3600 }`. Blank padding rows are dropped rather than reported.
- **Side effects.** One row in `import_previews` with `kind: 'topics'` — a value the
  table's CHECK constraint has allowed since `0005`.

### `POST /api/imports/syllabus/commit`

- **Purpose.** Write the approved rows.
- **Permission.** Active member. The preview is fetched filtered by `id`,
  `workspace_id` **and** `owner_id`, and its `kind` must be `topics`, so another
  teacher's preview — or a timetable preview — cannot be committed through this route.
- **Request body.** `ImportCommitSchema`: `{ previewId, acceptRows }`, `.strict()`.
- **Validation.** `acceptRows` comes from the request, so each row is re-checked against
  the `valid` flag the **server** set. Without that, a crafted call could commit a row the
  server rejected — an empty title, say — and fail the whole write on a CHECK.
- **Writes.** One `insert` per chunk of 500 rows, **not one per row**. The Workers free
  plan allows 50 subrequests per request, so a row-at-a-time loop would have died around
  the 45th insert of a 500-row import, after writing 44 topics, and reported "the import
  failed" to a teacher who now had 44 topics. PostgREST applies one request as one
  statement, so a chunk is atomic.
- **Idempotency.** `syllabus_topics_identity_idx`
  ([0021](../supabase/migrations/0021_topic_identity.sql)) is the real guarantee, as the
  unique constraint on `schedule_slots` is for the timetable. The application's duplicate
  check is a read followed by a write, and two requests that interleave between the two
  both see "not present"; the index is what stops a double-click doubling a syllabus. A
  chunk that violates it is counted as `skipped`.
- **Context is re-read** at commit rather than trusted from the preview: a teacher may
  have added the missing subject, or the topic itself, in the hour in between.
- **Response `200`.** `{ requested, createdTopics, skipped }`. `requested` is returned so
  a caller can tell "500 accepted, 500 created" from "500 accepted, 44 created"; the
  client reports the difference rather than swallowing it.
- **Side effects.** The preview is **deleted**, so it is single-use. Committing the same
  id twice is `404 not_found`.

## 13. Endpoint index

Permission column: _P_ public, _M_ active member, _O_ owner-restricted, _SA_ Super
Admin. The table lists 86 routes; `grep -c "router\." worker/routes/*.ts` finds 103
registrations, so the index is behind the code and is not the place to settle whether a
route exists — the router files are.

| #   | Method | Path                                     |                       | File                                                      |
| --- | ------ | ---------------------------------------- | --------------------- | --------------------------------------------------------- |
| 1   | GET    | `/api/health`                            | P                     | [core.ts](../worker/routes/core.ts)                       |
| 2   | GET    | `/api/config`                            | P                     | [core.ts](../worker/routes/core.ts)                       |
| 3   | GET    | `/api/me`                                | O                     | [core.ts](../worker/routes/core.ts)                       |
| 4   | PATCH  | `/api/me`                                | O                     | [core.ts](../worker/routes/core.ts)                       |
| 5   | POST   | `/api/push/subscribe`                    | O                     | [core.ts](../worker/routes/core.ts)                       |
| 6   | DELETE | `/api/push/subscribe`                    | O                     | [core.ts](../worker/routes/core.ts)                       |
| 7   | GET    | `/api/push/status`                       | O                     | [core.ts](../worker/routes/core.ts)                       |
| 8   | GET    | `/api/quotes`                            | M                     | [core.ts](../worker/routes/core.ts)                       |
| 9   | GET    | `/api/subjects`                          | M                     | [curriculum.ts](../worker/routes/curriculum.ts)           |
| 10  | POST   | `/api/subjects`                          | M / SA for shared     | [curriculum.ts](../worker/routes/curriculum.ts)           |
| 11  | PATCH  | `/api/subjects/:id`                      | O / SA for shared     | [curriculum.ts](../worker/routes/curriculum.ts)           |
| 12  | GET    | `/api/classes`                           | O                     | [curriculum.ts](../worker/routes/curriculum.ts)           |
| 13  | POST   | `/api/classes`                           | O                     | [curriculum.ts](../worker/routes/curriculum.ts)           |
| 14  | DELETE | `/api/classes/:id`                       | O                     | [curriculum.ts](../worker/routes/curriculum.ts)           |
| 15  | GET    | `/api/terms`                             | M                     | [curriculum.ts](../worker/routes/curriculum.ts)           |
| 16  | POST   | `/api/terms`                             | **SA**                | [curriculum.ts](../worker/routes/curriculum.ts)           |
| 17  | GET    | `/api/topics`                            | O                     | [curriculum.ts](../worker/routes/curriculum.ts)           |
| 18  | POST   | `/api/topics`                            | O                     | [curriculum.ts](../worker/routes/curriculum.ts)           |
| 19  | PATCH  | `/api/topics/:id/progress`               | O                     | [curriculum.ts](../worker/routes/curriculum.ts)           |
| 20  | GET    | `/api/today`                             | O                     | [schedule.ts](../worker/routes/schedule.ts)               |
| 21  | GET    | `/api/schedule`                          | O                     | [schedule.ts](../worker/routes/schedule.ts)               |
| 22  | GET    | `/api/slots`                             | O                     | [schedule.ts](../worker/routes/schedule.ts)               |
| 23  | POST   | `/api/slots`                             | O                     | [schedule.ts](../worker/routes/schedule.ts)               |
| 24  | DELETE | `/api/slots/:id`                         | O                     | [schedule.ts](../worker/routes/schedule.ts)               |
| 25  | POST   | `/api/exceptions`                        | O                     | [schedule.ts](../worker/routes/schedule.ts)               |
| 26  | DELETE | `/api/exceptions/:id`                    | O                     | [schedule.ts](../worker/routes/schedule.ts)               |
| 27  | GET    | `/api/calendar`                          | M                     | [schedule.ts](../worker/routes/schedule.ts)               |
| 28  | POST   | `/api/calendar`                          | **SA**                | [schedule.ts](../worker/routes/schedule.ts)               |
| 29  | GET    | `/api/lessons`                           | O / M if shared       | [lessons.ts](../worker/routes/lessons.ts)                 |
| 30  | GET    | `/api/lessons/:id`                       | O / M if shared       | [lessons.ts](../worker/routes/lessons.ts)                 |
| 31  | GET    | `/api/lessons/:id/presentation`          | O / M if shared       | [lessons.ts](../worker/routes/lessons.ts)                 |
| 32  | POST   | `/api/lessons`                           | O                     | [lessons.ts](../worker/routes/lessons.ts)                 |
| 33  | PATCH  | `/api/lessons/:id`                       | O                     | [lessons.ts](../worker/routes/lessons.ts)                 |
| 34  | DELETE | `/api/lessons/:id`                       | O                     | [lessons.ts](../worker/routes/lessons.ts)                 |
| 35  | POST   | `/api/lessons/:id/copy`                  | O / M if shared       | [lessons.ts](../worker/routes/lessons.ts)                 |
| 36  | POST   | `/api/carry-forward`                     | O                     | [lessons.ts](../worker/routes/lessons.ts)                 |
| 37  | GET    | `/api/carry-forward`                     | O                     | [lessons.ts](../worker/routes/lessons.ts)                 |
| 38  | GET    | `/api/quizzes`                           | O / M if shared       | [quizzes.ts](../worker/routes/quizzes.ts)                 |
| 39  | GET    | `/api/quizzes/:id`                       | O / M if shared       | [quizzes.ts](../worker/routes/quizzes.ts)                 |
| 40  | GET    | `/api/quizzes/:id/presentation`          | O / M if shared       | [quizzes.ts](../worker/routes/quizzes.ts)                 |
| 41  | GET    | `/api/quizzes/:id/answers`               | **O only**            | [quizzes.ts](../worker/routes/quizzes.ts)                 |
| 42  | POST   | `/api/quizzes`                           | O                     | [quizzes.ts](../worker/routes/quizzes.ts)                 |
| 43  | PATCH  | `/api/quizzes/:id`                       | O                     | [quizzes.ts](../worker/routes/quizzes.ts)                 |
| 44  | DELETE | `/api/quizzes/:id`                       | O                     | [quizzes.ts](../worker/routes/quizzes.ts)                 |
| 45  | POST   | `/api/quiz-results`                      | O                     | [quizzes.ts](../worker/routes/quizzes.ts)                 |
| 46  | GET    | `/api/quiz-results`                      | O                     | [quizzes.ts](../worker/routes/quizzes.ts)                 |
| 47  | GET    | `/api/tasks`                             | O                     | [work.ts](../worker/routes/work.ts)                       |
| 48  | POST   | `/api/tasks`                             | O                     | [work.ts](../worker/routes/work.ts)                       |
| 49  | PATCH  | `/api/tasks/:id`                         | O                     | [work.ts](../worker/routes/work.ts)                       |
| 50  | DELETE | `/api/tasks/:id`                         | O                     | [work.ts](../worker/routes/work.ts)                       |
| 51  | GET    | `/api/class-logs`                        | **O only**            | [work.ts](../worker/routes/work.ts)                       |
| 52  | POST   | `/api/class-logs`                        | O                     | [work.ts](../worker/routes/work.ts)                       |
| 53  | GET    | `/api/review`                            | O                     | [work.ts](../worker/routes/work.ts)                       |
| 54  | GET    | `/api/ai/quota`                          | M                     | [ai.ts](../worker/routes/ai.ts)                           |
| 55  | POST   | `/api/ai/generate`                       | O for referenced rows | [ai.ts](../worker/routes/ai.ts)                           |
| 56  | POST   | `/api/ai/regenerate`                     | **O only**            | [ai.ts](../worker/routes/ai.ts)                           |
| 57  | POST   | `/api/ai/translate`                      | M                     | [ai.ts](../worker/routes/ai.ts)                           |
| 58  | GET    | `/api/resources`                         | O / M if shared       | [resources.ts](../worker/routes/resources.ts)             |
| 59  | POST   | `/api/resources/link`                    | O                     | [resources.ts](../worker/routes/resources.ts)             |
| 60  | POST   | `/api/resources/publish`                 | **O only**            | [resources.ts](../worker/routes/resources.ts)             |
| 61  | POST   | `/api/resources/:id/share`               | **O only**            | [resources.ts](../worker/routes/resources.ts)             |
| 62  | DELETE | `/api/resources/:id/share`               | **O only**            | [resources.ts](../worker/routes/resources.ts)             |
| 63  | POST   | `/api/attachments/upload-url`            | O                     | [resources.ts](../worker/routes/resources.ts)             |
| 64  | GET    | `/api/attachments/:id/url`               | **O only**            | [resources.ts](../worker/routes/resources.ts)             |
| 65  | DELETE | `/api/attachments/:id`                   | **O only**            | [resources.ts](../worker/routes/resources.ts)             |
| 66  | GET    | `/api/admin/teachers`                    | **SA**                | [admin.ts](../worker/routes/admin.ts)                     |
| 67  | POST   | `/api/admin/invites`                     | **SA**                | [admin.ts](../worker/routes/admin.ts)                     |
| 68  | DELETE | `/api/admin/invites/:id`                 | **SA**                | [admin.ts](../worker/routes/admin.ts)                     |
| 69  | PATCH  | `/api/admin/teachers/:id/status`         | **SA**                | [admin.ts](../worker/routes/admin.ts)                     |
| 70  | POST   | `/api/admin/teachers/:id/reset-password` | **SA**                | [admin.ts](../worker/routes/admin.ts)                     |
| 71  | GET    | `/api/admin/settings`                    | **SA**                | [admin.ts](../worker/routes/admin.ts)                     |
| 72  | PATCH  | `/api/admin/settings`                    | **SA**                | [admin.ts](../worker/routes/admin.ts)                     |
| 73  | GET    | `/api/admin/audit`                       | **SA**                | [admin.ts](../worker/routes/admin.ts)                     |
| 74  | GET    | `/api/admin/usage`                       | **SA**                | [admin.ts](../worker/routes/admin.ts)                     |
| 75  | GET    | `/api/imports/timetable/template`        | M                     | [imports.ts](../worker/routes/imports.ts)                 |
| 76  | POST   | `/api/imports/timetable/preview`         | O                     | [imports.ts](../worker/routes/imports.ts)                 |
| 77  | POST   | `/api/imports/timetable/commit`          | O                     | [imports.ts](../worker/routes/imports.ts)                 |
| 78  | GET    | `/api/exports/timetable`                 | O                     | [imports.ts](../worker/routes/imports.ts)                 |
| 79  | GET    | `/api/exports/results`                   | O                     | [imports.ts](../worker/routes/imports.ts)                 |
| 80  | GET    | `/api/imports/syllabus/template`         | M                     | [syllabus-import.ts](../worker/routes/syllabus-import.ts) |
| 81  | POST   | `/api/imports/syllabus/preview`          | O                     | [syllabus-import.ts](../worker/routes/syllabus-import.ts) |
| 82  | POST   | `/api/imports/syllabus/commit`           | O                     | [syllabus-import.ts](../worker/routes/syllabus-import.ts) |
| 83  | PATCH  | `/api/classes/:id`                       | O                     | [curriculum.ts](../worker/routes/curriculum.ts)           |
| 84  | GET    | `/api/trash`                             | **O only**            | [core.ts](../worker/routes/core.ts)                       |
| 85  | POST   | `/api/trash/restore`                     | **O only**            | [core.ts](../worker/routes/core.ts)                       |
| 86  | POST   | `/api/trash/empty`                       | **O only**            | [core.ts](../worker/routes/core.ts)                       |

**Endpoints that do not exist**, noted because their absence is a fact about the API
rather than an oversight to be guessed at:

- No `GET`, `POST`, `PATCH` or `DELETE` for `extra_periods`, although the table, its RLS
  policies and the code that reads it in `loadTeachingDays` all exist.
- No `PATCH` for `calendar_days`, `terms`, `syllabus_topics` (beyond `/progress`),
  `class_logs`, `quiz_results`, `quotes`, `resources` or `carry_forwards`; and no
  `DELETE` for `terms`, `class_logs`, `quiz_results`, `quotes` or `carry_forwards`. This
  bullet previously said there was no `DELETE` for `syllabus_topics` or `resources`
  either: `DELETE /api/topics/:id` and `DELETE /api/resources/:id` both exist, are soft
  deletes since 0030, and are not yet written up above.
- No endpoint that sets `carry_forwards.resolved_at`.
- No endpoint that changes a membership's `role`, so the `teacher.role_change` audit
  action is never written and the only route to Super Admin is
  [scripts/bootstrap-super-admin.mjs](../scripts/bootstrap-super-admin.mjs).
- No endpoint that writes `quotes`, so the board-quote library can only be populated by
  `app_seed_catalog` or direct SQL.
- No `topics` import, although `import_previews.kind` permits `'topics'`.
- No endpoint returns `quiz_question_results`.
- No sign-in, sign-out, SELF-SERVICE password-reset or token-refresh endpoint: the
  browser talks to Supabase Auth directly through
  [src/lib/auth.ts](../src/lib/auth.ts) for all of those. The one exception is
  `POST /api/admin/teachers/:id/reset-password`, which exists because the
  teacher it is for cannot reach the browser-side path at all — there is no
  session to call it from.
- No `/api/version`, no OpenAPI document and no API versioning in the path.
