# Architecture

This document describes the system as it is implemented in this repository. Every
structural claim below links to the file that carries it. Where something is absent,
that is stated rather than implied.

For the open-source projects that informed particular decisions, see
[docs/REFERENCES.md](REFERENCES.md); the reasoning is not repeated here. The numbered
architecture decision records live in [docs/adr](adr/).

---

## 1. System overview

LessonWell is a private, all-subject teacher workspace. A teacher plans a timetable,
keeps a syllabus, drafts and edits lessons and quizzes, records class-level results,
teaches from a projector view, and downloads material for offline use. An AI assistant
produces drafts that the teacher reviews and approves; it never writes to the database
on its own.

There are three deployed parts:

| Part | Where it runs | Entry point |
| --- | --- | --- |
| React PWA | the browser | [src/main.tsx](../src/main.tsx), [index.html](../index.html) |
| API and asset server | one Cloudflare Worker | [worker/index.ts](../worker/index.ts) |
| Database, auth, storage | Supabase (Postgres) | [supabase/migrations](../supabase/migrations) |

Supabase Postgres is the source of truth for all application data. The Worker holds no
durable state of its own: it has no KV namespace, no D1 binding, no Durable Object and
no R2 bucket. The only binding declared in [wrangler.jsonc](../wrangler.jsonc) is
`ASSETS`, the static-asset server. Rate-limit counters, AI quota counters, idempotency
records and import previews are all Postgres tables
([supabase/migrations/0005_operations.sql](../supabase/migrations/0005_operations.sql)).

The product name is configurable. [vite.config.ts](../vite.config.ts) reads
`VITE_APP_NAME` at build time for the web manifest, and the Worker reads `APP_NAME`
from its environment in [worker/env.ts](../worker/env.ts); both default to
`LessonWell`.

---

## 2. Architecture pattern, and why

The pattern is a **single-origin Worker serving both the static client and the API, in
front of a Postgres database whose row-level security is the authorisation boundary.**

Three properties follow, and each is load-bearing:

1. **One origin, therefore no CORS and no cookies.** The Worker returns static assets
   for every path that is not `/api/`, and handles `/api/` itself
   ([worker/index.ts](../worker/index.ts)). `assets.run_worker_first` in
   [wrangler.jsonc](../wrangler.jsonc) is set to `["/api/*"]` so an asset route cannot
   shadow the API. The client sends a Bearer token, never a cookie
   ([src/lib/api.ts](../src/lib/api.ts)), so there is no CSRF surface to defend and no
   CORS configuration anywhere in the repository. See
   [ADR-001](adr/ADR-001-single-worker-origin.md).

2. **Authentication and authorisation are resolved before dispatch.** The fetch handler
   in [worker/index.ts](../worker/index.ts) calls `requirePrincipal` from
   [worker/auth.ts](../worker/auth.ts) before it invokes any authenticated route
   handler. A handler cannot be written that forgets to check the session, because the
   only way it is reachable is through that path. The handler context type
   ([worker/context.ts](../worker/context.ts)) makes `principal` non-optional on
   `AuthedContext`.

3. **RLS, not handler logic, decides who sees what.** Ordinary data access uses
   `userClient` from [worker/supabase.ts](../worker/supabase.ts), which forwards the
   teacher's own JWT to PostgREST so Postgres evaluates the policies in
   [supabase/migrations/0006_rls.sql](../supabase/migrations/0006_rls.sql) as that
   teacher. `serviceClient`, which bypasses RLS, is used only by the admin surface,
   audit writes, rate limiting, AI quota reservation and the scheduled sweep. See
   [ADR-002](adr/ADR-002-rls-as-enforcement.md).

---

## 3. Technology stack

Versions are the ranges declared in [package.json](../package.json). Node `>=22.12.0`
is required by the `engines` field.

### Runtime dependencies

| Package | Version range | Role |
| --- | --- | --- |
| `react` | `^19.3.1` | UI |
| `react-dom` | `^19.3.1` | DOM renderer |
| `zod` | `^4.6.7` | request, domain and stored-document validation |
| `@supabase/supabase-js` | `^2.119.2` | browser-side Supabase **Auth** only ([src/lib/auth.ts](../src/lib/auth.ts)) |
| `fflate` | `^0.8.3` | zip inflate/deflate for the xlsx reader and writer |

### Build and development dependencies

| Package | Version range | Role |
| --- | --- | --- |
| `vite` | `^8.4.0` | client build and dev server |
| `@vitejs/plugin-react` | `^6.3.0` | React fast refresh and JSX transform |
| `vite-plugin-pwa` | `^2.0.0` | web manifest and `injectManifest` service worker |
| `workbox-build`, `workbox-precaching`, `workbox-window` | `^7.4.1` | precache manifest injection and client-side update prompt |
| `typescript` | `^5.9.3` | two project configs: [tsconfig.json](../tsconfig.json) and [tsconfig.worker.json](../tsconfig.worker.json) |
| `wrangler` | `^4.168.0` | Worker dev and deploy |
| `@cloudflare/workers-types` | `^5.20261125.1` | Worker runtime types |
| `vitest` | `^5.1.2` | test runner ([vitest.config.ts](../vitest.config.ts)) |
| `happy-dom` | `^21.0.4` | DOM for component-level tests |
| `pg`, `@electric-sql/pglite` | `^8.23.1`, `^0.6.0` | Postgres access for migrations and the integration tests |
| `eslint`, `typescript-eslint`, `@eslint/js`, `eslint-plugin-react-hooks`, `globals` | `^10.15.0`, `^8.74.0`, `^10.0.1`, `^7.1.1`, `^17.14.0` | linting ([eslint.config.js](../eslint.config.js)) |
| `prettier` | `^3.10.1` | formatting |

`overrides` pins `glob` to `^14.0.6` and `minimatch` to `^11.0.9`.

### Platform configuration

From [wrangler.jsonc](../wrangler.jsonc):

- `compatibility_date` is `2026-11-01`, with `nodejs_compat`.
- `assets.directory` is `./dist/client`, `not_found_handling` is
  `single-page-application`.
- `observability` is enabled with `head_sampling_rate: 1`.
- `triggers.crons` is `["*/15 * * * *"]`.
- Non-secret vars: `APP_NAME`, `SCHOOL_TIMEZONE` (`Asia/Kolkata`), `AI_PROVIDER`
  (`gemini`), `AI_MODEL` (`gemini-2.5-flash`), `AI_ENABLED` (`true`), `ENVIRONMENT`
  (`production`).
- Secrets are not listed in the config; the comment names them as `SUPABASE_URL`,
  `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, `GEMINI_API_KEY`,
  `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT`. The same list appears as
  the typed `Env` interface in [worker/env.ts](../worker/env.ts).

---

## 4. System components

### 4.1 Frontend — [src/](../src)

Responsibilities: rendering, local interaction state, offline storage of material the
teacher explicitly downloads, and Supabase Auth sign-in. It does **not** query
application data from Supabase.

- [src/lib/api.ts](../src/lib/api.ts) is the only module that calls `/api`. It attaches
  the current access token, converts error bodies into `ApiClientError`, and exposes
  `get`/`post`/`patch`/`delete`/`blob`/`upload`. `newIdempotencyKey()` lives here.
- [src/lib/auth.ts](../src/lib/auth.ts) is the only module that constructs a
  `@supabase/supabase-js` client. It uses it for `auth` calls alone —
  `signInWithPassword`, `signInWithOtp`, `updateUser`, `signOut`, `getSession`,
  `onAuthStateChange` — and fetches `/api/config` to learn the Supabase URL and anon
  key at runtime rather than baking them into the bundle.
- [src/lib/offline.ts](../src/lib/offline.ts) owns IndexedDB (`lessonwell-offline`,
  version 1, one `records` store). Every key is `${userId}:${kind}:${id}` and every
  read filters by the current user, so records belonging to another account on a shared
  device are never matched. Quiz answers are a separate record kind
  (`quiz_answers`) from the presentation payload.
- [src/sw.ts](../src/sw.ts) is the service worker. It precaches the injected manifest
  and handles **only** same-origin navigation requests as an offline fallback; it
  returns early for any path starting with `/api/`, and has no runtime-caching rule at
  all. See [ADR-007](adr/ADR-007-offline-strategy.md).
- [src/components/Diagram.tsx](../src/components/Diagram.tsx) renders validated diagram
  data as SVG the application controls.

### 4.2 Worker — [worker/](../worker)

Responsibilities: serving assets, authenticating and authorising every API request,
validating input, orchestrating the AI provider, rate limiting, auditing, signing
Storage URLs, parsing and writing spreadsheets, and running the scheduled reminder
sweep.

| Module | Responsibility |
| --- | --- |
| [worker/index.ts](../worker/index.ts) | `fetch` and `scheduled` handlers; router wiring; the method allowlist; the top-level error boundary |
| [worker/env.ts](../worker/env.ts) | `Env` interface, `readConfig`, capability flags, `configProblems` |
| [worker/auth.ts](../worker/auth.ts) | local JWT verification against JWKS or the HS256 secret; per-request membership lookup; `requireSuperAdmin` |
| [worker/context.ts](../worker/context.ts) | `PublicContext` and `AuthedContext` |
| [worker/supabase.ts](../worker/supabase.ts) | PostgREST client, `userClient` and `serviceClient` |
| [worker/http.ts](../worker/http.ts) | `Router`, `readJson`, `parseQuery`, `requireUuid`, security headers, `errorResponse` |
| [worker/ratelimit.ts](../worker/ratelimit.ts) | `RATE_LIMITS` table, `enforceRateLimit`, `clientIp` |
| [worker/audit.ts](../worker/audit.ts) | `audit()` with a metadata key allowlist |
| [worker/log.ts](../worker/log.ts) | structured logging with a field allowlist and `actorRef` hashing |
| [worker/scheduled.ts](../worker/scheduled.ts) | housekeeping RPC and the per-workspace reminder sweep |
| [worker/ai/](../worker/ai) | provider interface, Gemini adapter, prompt assembly, provider JSON Schemas, quota/idempotency orchestration |
| [worker/sheets/](../worker/sheets) | the bounded xlsx reader and the xlsx/CSV writer |
| [worker/push/vapid.ts](../worker/push/vapid.ts) | VAPID JWT signing and RFC 8291 `aes128gcm` payload encryption on WebCrypto |
| [worker/routes/](../worker/routes) | every endpoint; 78 registrations in total |

### 4.3 Database — [supabase/](../supabase)

Responsibilities: storing every row, enforcing tenancy and ownership through RLS,
enforcing shape through CHECK constraints and unique keys, and providing the atomic
operations the Worker cannot do correctly on its own (rate limiting, quota reservation,
reminder claiming). Full detail is in [docs/DATABASE.md](DATABASE.md).

---

## 5. Request flow

```
                      ┌──────────────────────────────────────────┐
  browser             │  Cloudflare Worker (one origin)          │
  ───────             │  worker/index.ts                         │
                      │                                          │
  GET /planner/…  ───►│ pathname not /api/  ──► env.ASSETS.fetch │──► dist/client
                      │                         withHeaders()    │    (SPA fallback)
                      │                                          │
  POST /api/… ───────►│ 1  readConfig(env)            env.ts     │
  Authorization:      │ 2  securityHeaders()          http.ts    │
  Bearer <jwt>        │ 3  method in GET/POST/PATCH/DELETE?      │
                      │        no  ──► 400 invalid_request + Allow
                      │ 4  publicRouter.match()                  │
                      │        hit ──► handler ──► response      │  /api/health
                      │                                          │  /api/config
                      │ 5  authedRouter.match()                  │
                      │        miss + other methods ──► 400+Allow│
                      │        miss              ──► 404         │
                      │ 6  capabilities.database?                │
                      │        no  ──► 503 feature_not_configured│
                      │ 7  enforceRateLimit('api', ip:<CF-IP>)  ─┼──┐
                      │ 8  requirePrincipal()         auth.ts    │  │
                      │      a. verify JWT sig/exp/iss/aud  ─────┼──┼─► Supabase
                      │      b. SELECT memberships (user token)──┼──┼─► Auth JWKS
                      │         suspended ──► 403 account_suspended │
                      │         absent    ──► 403 not_a_member   │  │
                      │ 9  enforceRateLimit(api|write|admin, uid)┼──┤
                      │10  handler(AuthedContext, params)        │  │
                      │      userClient  → PostgREST as teacher ─┼──┤
                      │      serviceClient → PostgREST, no RLS  ─┼──┤
                      │      worker/ai/* → Gemini REST          ─┼──┼─► generativelanguage
                      │11  log.info({ route pattern, status, … })│  │   .googleapis.com
                      │12  withHeaders(response, securityHeaders)│  │
                      │                                          │  │
                      │  catch ApiError  ──► errorResponse()     │  │
                      │  catch other     ──► 500 internal_error  │  │
                      └──────────────────────────────────────────┘  │
                                                                    ▼
                      ┌──────────────────────────────────────────────────────┐
  cron */15 * * * * ─►│ scheduled(): runReminderSweep()  worker/scheduled.ts │
                      │   app_prune_ephemeral() → per workspace: timezone,   │
                      │   teaching day, calendar_days, active members,       │
                      │   app_claim_reminder(), sendPushNotification()       │
                      └──────────────────────────────────────────────────────┘
                                   Supabase Postgres + Auth + Storage
```

Rate limiting runs twice for an authenticated request: once by IP before any token
work, and once by user id after the principal is known. `limitFor` in
[worker/index.ts](../worker/index.ts) selects `admin` for `/api/admin/`, otherwise
`api` for `GET` and `write` for everything else. Some handlers add a third, narrower
limit of their own (`ai` and `upload`).

---

## 6. Data flow for one real request

Tracing `POST /api/ai/generate` with `mode: "explain"`, by actual function name.

1. **Client.** A screen calls
   `api.post('/api/ai/generate', body)` ([src/lib/api.ts](../src/lib/api.ts)). The body
   carries `idempotencyKey` from `newIdempotencyKey()`, generated once when the form
   opened and reused for every retry of that submission.

2. **Worker dispatch.** `fetch` in [worker/index.ts](../worker/index.ts) runs
   `readConfig`, `securityHeaders`, the method check, then `publicRouter.match` (miss)
   and `authedRouter.match` (hit, pattern `/api/ai/generate`). It checks
   `config.capabilities.database`, calls `enforceRateLimit(env, log, 'api', 'ip:…')`,
   then `requirePrincipal`.

3. **Authentication.** `authenticate` ([worker/auth.ts](../worker/auth.ts)) parses the
   `Authorization: Bearer` header, rejects a token over 8192 characters, splits it with
   `splitToken`, and calls `verifySignature`. `alg` is looked up in `ALLOWED_ALGS`
   (`ES256`, `RS256`, `HS256`) and is never used to pick a key type from the token
   itself; for asymmetric algorithms `fetchJwks` reads
   `<SUPABASE_URL>/auth/v1/.well-known/jwks.json` through a 10-minute module-scope
   cache, filters candidates by `kid` **and** published `alg`, and verifies with
   WebCrypto. `exp`, `iat` (no more than 300 s ahead), `iss` (must start with
   `SUPABASE_URL`), `aud` (must include `authenticated`) and `sub` (must be a uuid) are
   all checked.

4. **Authorisation.** `loadMembership` queries
   `GET /rest/v1/memberships?select=workspace_id,role,status&user_id=eq.<uid>&limit=1`
   **with the teacher's own token**, so the `memberships_select_self` policy applies. A
   `suspended` row raises `account_suspended`; anything other than `active` raises
   `not_a_member`. This is why suspending a teacher takes effect on their next request
   without any session-invalidation step.

5. **Second rate limit.** `enforceRateLimit(env, log, 'write', principal.user.userId)`.

6. **Handler entry.** The handler registered by `registerAiRoutes`
   ([worker/routes/ai.ts](../worker/routes/ai.ts)) calls
   `readJson(ctx.request, AiGenerateSchema)` ([worker/http.ts](../worker/http.ts) and
   [shared/api.ts](../shared/api.ts)). `readJson` requires an
   `application/json` content type, caps the body at 512 KiB both by declared
   `content-length` and by actual length, and runs `parseOrThrow`. The schema is
   `.strict()` and contains no `ownerId` or `workspaceId` field, so those cannot be
   supplied.

7. **AI capability and third rate limit.** The handler throws
   `feature_not_configured` unless `ctx.config.capabilities.ai`, then calls
   `enforceRateLimit(ctx.env, ctx.log, 'ai', ctx.principal.user.userId)` — 10 per 60 s.

8. **Context gathering.** `gatherContext` reads the subject, optionally the class and
   optionally the topic **through `userClient`**, so RLS decides whether this teacher
   may reference those ids. Any row RLS hides becomes a `not_found`. The topic title and
   recorded objectives are adopted when the request did not supply its own.

9. **Prompt assembly.** `systemPrompt('explain')` and `buildLessonPrompt(promptCtx)`
   ([worker/ai/prompts.ts](../worker/ai/prompts.ts)). Developer instructions go in
   `system`. Teacher-originated text goes through `fence()`, which wraps it in a marker
   containing a fresh `crypto.randomUUID()` slice so the text cannot close its own
   fence, and caps it at 8000 characters. The section-by-section specification is
   generated from `SECTION_SPECS` in [shared/lesson.ts](../shared/lesson.ts), so the
   prompt and the validator cannot drift.

10. **Reserve.** `runAiRequest` ([worker/ai/service.ts](../worker/ai/service.ts))
    computes `hashRequest(requestFingerprint)` — a SHA-256 over the fields that would
    change the answer, excluding the idempotency key itself — and calls
    `app_ai_reserve` through `serviceClient`. That function locks the `workspaces` row
    `FOR UPDATE`, so two concurrent requests cannot both pass the same limit. Its
    verdict is handled as: `replay` → return the stored response with
    `replayed: true` and no provider call; `in_flight` → `409 conflict`;
    `key_reused` → `400 invalid_request`; `teacher_quota` or `workspace_quota` →
    `429 ai_quota_exhausted`; `allowed` → continue with a `pending` `ai_requests` row.

11. **Call.** `resolveProvider` returns `createGeminiProvider(GEMINI_API_KEY, aiModel)`
    ([worker/ai/gemini.ts](../worker/ai/gemini.ts)). `generate` POSTs to
    `https://generativelanguage.googleapis.com/v1beta/models/<model>:generateContent`
    with the API key in the `x-goog-api-key` header (not a query parameter),
    `responseMimeType: 'application/json'`, `responseSchema: LESSON_RESPONSE_SCHEMA`
    ([worker/ai/schemas.ts](../worker/ai/schemas.ts)), four `safetySettings`, and
    `AbortSignal.timeout(45_000)`. The provider has no tools, no callbacks and no
    database access — the interface in
    [worker/ai/provider.ts](../worker/ai/provider.ts) is a pure function from a bounded
    request to an `AiOutcome`. A `429` becomes `status: 'quota'`; an abort becomes
    `timeout`; a non-OK status becomes `error` with only `http_<status>` as the reason.

12. **Re-validate.** Back in `runAiRequest`, `options.validate` runs
    `buildLessonDraft` ([worker/routes/ai.ts](../worker/routes/ai.ts)). That starts from
    `emptyLessonBody(language)`, and for each returned section calls `adoptSection`,
    which runs `filterValidDiagrams` ([shared/diagram.ts](../shared/diagram.ts)) —
    dropping, not failing on, a diagram whose arithmetic contradicts itself — and then
    `LessonSectionSchema.safeParse` with `origin: 'ai'` and a server-set `generatedAt`.
    Sections the model omitted are filled with `emptySection(kind)`. `body.sources` is
    derived from whether the teacher actually supplied text, not from the model's
    `usedTeacherSource` claim. Zero recognisable sections raises
    `ai_invalid_output`.

13. **Complete.** `finish('ok', validated, latency, inputTokens, outputTokens)` calls
    `app_ai_complete`, which marks the `ai_requests` row `ok`, stores the validated
    response for replay, and inserts the `ai_usage` row. Usage is recorded only for a
    real provider answer, so a timeout does not consume the teacher's allowance. A
    failure inside `finish` is logged and swallowed, so recording the outcome cannot
    turn a successful generation into a failed request.

14. **Response.** The handler returns
    `json({ draft, replayed, quota })`. `log.info` in
    [worker/index.ts](../worker/index.ts) records the route **pattern**, status,
    duration, `actorRef(userId)` (a 10-hex-character SHA-256 prefix) and the role.
    `withHeaders` applies the security headers. Nothing is written to `lessons`: the
    teacher reviews the draft and saves it through `POST /api/lessons`.

---

## 7. Project structure

```
.
├── index.html                     SPA shell; the only HTML entry point
├── package.json                   dependencies and the npm scripts
├── wrangler.jsonc                 Worker name, assets binding, vars, cron trigger
├── vite.config.ts                 client build, PWA plugin, @shared and @ aliases, /api dev proxy
├── vitest.config.ts               test environment and include globs
├── tsconfig.json                  client + shared project
├── tsconfig.worker.json           Worker project (separate lib and types)
├── eslint.config.js               flat ESLint config
├── .dev.vars.example              local Worker secrets template
├── .env.example                   local client/script environment template
│
├── docs/
│   ├── REFERENCES.md              which open-source project informed which decision
│   ├── ARCHITECTURE.md            this file
│   ├── DATABASE.md                schema reference
│   ├── API.md                     endpoint reference
│   └── adr/                       ADR-001 … ADR-010 plus a README index
│
├── public/icons/                  192, 512 and maskable-512 PNG app icons
│
├── scripts/
│   ├── db-migrate.mjs             applies migrations, tracked in schema_migrations
│   ├── bootstrap-super-admin.mjs  creates the first workspace, membership and seed data
│   ├── backup.mjs                 exports every table to JSON
│   ├── restore.mjs                re-imports a backup
│   ├── build-sw.mjs               builds the service worker after the client build
│   ├── generate-vapid-keys.mjs    prints a VAPID key pair
│   ├── make-icons.mjs             generates the PWA icon set
│   └── lib/{env.mjs,tables.mjs,tables.d.mts}   env loading and the table list
│
├── shared/                        imported by BOTH the client and the Worker
│   ├── constants.ts               enums, LIMITS, allowed MIME types, default quotas
│   ├── errors.ts                  ERROR_CODES, ERROR_MESSAGES, ApiError
│   ├── api.ts                     every request and query Zod schema
│   ├── time.ts                    local-time and timezone arithmetic over Intl
│   ├── day.ts                     collapses schedule rules into one TeachingDay
│   ├── lesson.ts                  the section-keyed lesson document and its schema
│   ├── quiz.ts                    quiz body, answer key, approval and result validators
│   ├── diagram.ts                 diagram data schemas and the consistency checker
│   └── present.ts                 the classroom-safe projection and its assertion
│
├── src/                           the React PWA
│   ├── main.tsx                   React root and service-worker registration
│   ├── App.tsx                    shell, navigation and route switch
│   ├── sw.ts                      the service worker source (injectManifest)
│   ├── components/
│   │   ├── Diagram.tsx            renders validated diagram data as SVG
│   │   └── ui.tsx                 Button, Card, Callout, Form, TextField and friends
│   ├── lib/
│   │   ├── api.ts                 the ONLY module that calls /api
│   │   ├── auth.ts                the ONLY module that constructs a supabase-js client
│   │   ├── app-state.tsx          session, profile and config context
│   │   ├── router.tsx             the client-side router
│   │   ├── offline.ts             account-scoped IndexedDB for downloaded material
│   │   └── format.ts              display formatting helpers
│   ├── screens/                   Today, Planner, LessonEditor, Assistant, ClassMode,
│   │                              Review, Tasks, Resources, Downloads, Settings,
│   │                              Admin, Onboarding, SignIn, WorksheetPrint
│   └── styles/                    tokens.css, base.css, app.css, print.css
│
├── supabase/
│   ├── migrations/                0001_core … 0007_storage, applied in name order
│   └── seed/                      0001_catalog, 0002_demo — function definitions only
│
├── tests/
│   ├── unit/                      day, diagram, lesson, present, sheets, time
│   ├── integration/               rls, quota, backup
│   └── support/                   db harness and fixtures
│
└── worker/
    ├── index.ts                   fetch and scheduled handlers
    ├── env.ts                     Env, Config, capability flags
    ├── auth.ts                    JWT verification and membership lookup
    ├── context.ts                 PublicContext, AuthedContext
    ├── supabase.ts                PostgREST client; userClient and serviceClient
    ├── http.ts                    router, body parsing, security headers
    ├── ratelimit.ts               RATE_LIMITS and enforceRateLimit
    ├── audit.ts                   audit event writer with a metadata allowlist
    ├── log.ts                     allowlist logging and actorRef
    ├── scheduled.ts               reminder sweep and housekeeping
    ├── ai/
    │   ├── provider.ts            the AiProvider interface and AiOutcome union
    │   ├── gemini.ts              the Gemini REST adapter
    │   ├── prompts.ts             system prompts and fenced user prompts
    │   ├── schemas.ts             OpenAPI-subset response schemas for the provider
    │   └── service.ts             reserve → call → complete, plus readQuota
    ├── push/vapid.ts              VAPID JWT and aes128gcm encryption
    ├── sheets/
    │   ├── read.ts                the bounded xlsx and CSV reader
    │   └── write.ts               xlsx and CSV writers with formula-injection escaping
    └── routes/
        ├── core.ts                health, config, me, push, quotes
        ├── curriculum.ts          subjects, classes, terms, topics
        ├── schedule.ts            today, schedule, slots, exceptions, calendar
        ├── lessons.ts             lessons, presentation, copy, carry-forward
        ├── quizzes.ts             quizzes, presentation, answers, results
        ├── work.ts                tasks, class logs, weekly review
        ├── ai.ts                  quota, generate, regenerate, translate
        ├── resources.ts           library, sharing, attachments
        ├── admin.ts               roster, invites, status, settings, audit, usage
        └── imports.ts             timetable template, preview, commit, exports
```

---

## 8. Dependency rules

These are the rules the code actually follows. Each has been checked against the
repository.

1. **Screens never talk to Supabase, and never call `fetch` directly.**
   Verified: no file under [src/screens/](../src/screens) imports
   `@supabase/supabase-js`, and no file under `src/screens/` contains a `fetch(` call.
   The only `fetch` calls in `src/` are in [src/lib/api.ts](../src/lib/api.ts) (three),
   [src/lib/auth.ts](../src/lib/auth.ts) (one, to `/api/config`) and
   [src/sw.ts](../src/sw.ts) (one, the navigation fallback).

2. **Exactly one module constructs a Supabase client in the browser, and only for
   Auth.** [src/lib/auth.ts](../src/lib/auth.ts) calls `createClient` and uses only
   `supabase.auth.*`. Two screens import from it —
   [src/screens/SignIn.tsx](../src/screens/SignIn.tsx) imports
   `signInWithPassword` and `signInWithMagicLink`, and
   [src/screens/Settings.tsx](../src/screens/Settings.tsx) imports `getPublicConfig` —
   and neither receives a client object. Application data therefore reaches the browser
   only through `/api`.

   The browser does, by design, contact Supabase directly for two things: Auth
   (sign-in, token refresh, magic-link callback) and Storage downloads via a signed URL
   the Worker minted. Both are reflected in the CSP `connect-src` built by
   `securityHeaders` in [worker/http.ts](../worker/http.ts), which lists `'self'` plus
   the Supabase origin and its `wss:` form, and deliberately omits the AI provider.

3. **`shared/` imports nothing from `src/` or `worker/`.** The nine modules in
   [shared/](../shared) import only `zod` and each other. That is what lets the same
   `LessonBodySchema` validate a request in the Worker and a stored document in the
   client.

4. **Route handlers never construct a Supabase client themselves.** They call
   `userClient(ctx.principal, ctx.env)` or `serviceClient(ctx.env)` from
   [worker/supabase.ts](../worker/supabase.ts). `serviceClient` appears in only five
   places: [worker/routes/admin.ts](../worker/routes/admin.ts),
   [worker/audit.ts](../worker/audit.ts), [worker/ratelimit.ts](../worker/ratelimit.ts),
   [worker/ai/service.ts](../worker/ai/service.ts) and
   [worker/scheduled.ts](../worker/scheduled.ts).

5. **Values are never concatenated into a PostgREST filter.** `buildUrl` in
   [worker/supabase.ts](../worker/supabase.ts) takes `(column, operator, value)`
   triples; the column and operator come only from application code, and the value goes
   through `encodeFilterValue` and `URLSearchParams`. `update` and `delete` both refuse
   an unfiltered call outright.

6. **Ownership columns are server-derived.** No write schema in
   [shared/api.ts](../shared/api.ts) contains `ownerId`, `workspaceId`, `role` or
   `status` for the caller's own row, and every schema is `.strict()`, so adding such a
   field fails the whole request. Handlers set `workspace_id` from
   `ctx.principal.membership.workspaceId` and `owner_id` from
   `ctx.principal.user.userId`.

7. **The AI provider is reached only from `worker/ai/`.** `worker/routes/ai.ts` calls
   `runAiRequest`; only [worker/ai/gemini.ts](../worker/ai/gemini.ts) contains the
   provider URL. The browser never contacts the provider.

8. **The service worker never sees `/api`.** [src/sw.ts](../src/sw.ts) returns early
   for non-navigation requests, for cross-origin requests and for any pathname starting
   with `/api/`.

---

## 9. Key technical decisions

### 9.1 One Worker serves both the static app and `/api`

- **Decision.** A single Cloudflare Worker with an `ASSETS` binding handles every
  request; `/api/*` is marked `run_worker_first`.
- **Context.** A PWA that will eventually be wrapped as a Trusted Web Activity, and a
  team that does not want a CORS configuration to audit.
- **Alternatives.** Cloudflare Pages for the client with a separate Worker or Pages
  Function for the API; or calling Supabase PostgREST directly from the browser.
- **Reason.** One origin removes CORS entirely and removes CSRF with it, because the
  client authenticates with an `Authorization` header and no cookie
  ([src/lib/api.ts](../src/lib/api.ts)). A single host also means one domain to verify
  for the TWA. See [ADR-001](adr/ADR-001-single-worker-origin.md).

### 9.2 User-token PostgREST by default; service role only where it is unavoidable

- **Decision.** `userClient` forwards the teacher's JWT so RLS evaluates as that
  teacher. `serviceClient` bypasses RLS and is confined to five modules.
- **Context.** A multi-tenant schema where a single missing `owner_id` filter in a
  handler would be a cross-teacher data leak.
- **Alternatives.** Use the service role everywhere and filter in the Worker; or put
  all access behind Postgres functions.
- **Reason.** With the user token, a handler bug cannot widen access beyond what the
  policies in
  [supabase/migrations/0006_rls.sql](../supabase/migrations/0006_rls.sql) already allow
  — the policies are the boundary, and the handler only has to be right about shape.
  `app_is_active_member(workspace_id)` appears in every policy, which is what makes
  suspension effective against an already-issued token. Even
  `loadMembership` in [worker/auth.ts](../worker/auth.ts) reads with the user's token,
  so that path cannot become a way to read someone else's membership. See
  [ADR-002](adr/ADR-002-rls-as-enforcement.md).

### 9.3 Section-keyed lesson document

- **Decision.** A lesson body is `{ version: 1, language, sections: Record<SectionKind,
  LessonSection>, sources, assumptions }`, stored as `jsonb`
  ([shared/lesson.ts](../shared/lesson.ts)).
- **Context.** The requirement that regenerating one section must preserve teacher
  edits in every other section.
- **Alternatives.** Prose in a single text column; an ordered array of blocks; one row
  per section.
- **Reason.** Regeneration writes `sections[key]` only, so other sections are preserved
  *because they are not in the write path*, not because a merge rule remembered to
  spare them. `POST /api/ai/regenerate` returns one section object and the handler
  never touches the rest. Each section carries its own `origin`
  (`ai` / `teacher` / `ai_edited`) and `revision`, so the editor can label provenance
  honestly, and `PRESENTABLE_SECTIONS` in [shared/present.ts](../shared/present.ts) can
  allowlist kinds. The database backs this with three CHECK constraints on `lessons`
  (`body` is an object, `body->'sections'` is an object, `body->>'version'` is `'1'`).
  See [ADR-006](adr/ADR-006-section-keyed-lessons.md).

### 9.4 Data-driven diagrams

- **Decision.** The model emits a diagram kind and a small numeric payload; the client
  draws it. Eight kinds are defined in [shared/diagram.ts](../shared/diagram.ts).
- **Context.** A classroom diagram must agree with the text and the caption around it.
- **Alternatives.** Let the model emit SVG, HTML or Mermaid; or drop diagrams.
- **Reason.** Accepting markup would mean shipping unvalidated markup into the DOM and
  onto a projector. Instead Zod bounds every number, `checkDiagramConsistency`
  re-derives the arithmetic (`groups × perGroup === total`, `rows × columns ===
  product`, marks inside the number line, `shaded <= parts`, comparison row widths) and
  also parses any equation in the caption and checks it against the diagram's own
  figures. `filterValidDiagrams` drops an inconsistent diagram rather than failing the
  whole generation, because a lesson with correct text and no picture is still useful
  and a retry would cost another unit of a small daily quota. See
  [ADR-008](adr/ADR-008-data-driven-diagrams.md).

### 9.5 `injectManifest` service worker, hand-written fetch handler

- **Decision.** `VitePWA({ strategies: 'injectManifest', srcDir: 'src', filename:
  'sw.ts', registerType: 'prompt', injectRegister: null })` in
  [vite.config.ts](../vite.config.ts), with the handler written by hand in
  [src/sw.ts](../src/sw.ts).
- **Context.** The app is used on shared phones, and `/api` responses contain one
  teacher's lessons, class notes and quiz answers.
- **Alternatives.** `generateSW` with declarative `runtimeCaching` rules; or no service
  worker.
- **Reason.** A declarative runtime-caching rule is one regular expression away from
  catching an authenticated route. Owning the fetch handler means there is no `/api`
  caching code to get wrong: the handler returns early for non-navigations,
  cross-origin requests and `/api/` paths. Downloaded lesson content lives in
  account-scoped IndexedDB ([src/lib/offline.ts](../src/lib/offline.ts)) instead, where
  the key includes the user id. `injectManifest.maximumFileSizeToCacheInBytes` is 3 MiB
  so an unbounded precache fails the build rather than shipping. `registerType:
  'prompt'` means a new build never activates mid-lesson; the client posts
  `SKIP_WAITING` when the teacher accepts. See
  [ADR-007](adr/ADR-007-offline-strategy.md).

### 9.6 Postgres-based rate limiting

- **Decision.** A fixed-window counter in the `rate_limits` table, incremented by
  `app_rate_limit_hit` ([supabase/migrations/0005_operations.sql](../supabase/migrations/0005_operations.sql)),
  called from [worker/ratelimit.ts](../worker/ratelimit.ts).
- **Context.** One school's traffic, a free plan, and no desire to add a binding.
- **Alternatives.** Workers KV; a Durable Object; Cloudflare's own rate-limiting rules.
- **Reason.** Postgres is already a hard dependency, and `INSERT … ON CONFLICT DO
  UPDATE … RETURNING count` makes the increment and the read one atomic statement, so
  two concurrent callers cannot both observe the same pre-increment value. KV is
  eventually consistent and would undercount; a Durable Object is another moving part
  for counters that peak in the tens per minute. The limiter **fails open**: if the RPC
  itself fails, `enforceRateLimit` logs the exception and returns, because a brief
  database hiccup should degrade rate limiting rather than the whole application. See
  [ADR-010](adr/ADR-010-postgres-rate-limiting.md).

### 9.7 A purpose-built xlsx reader

- **Decision.** [worker/sheets/read.ts](../worker/sheets/read.ts) reads exactly three
  zip entries (`xl/worksheets/sheet1.xml`, `xl/sharedStrings.xml`, `xl/workbook.xml`)
  over `fflate`, with bounded regular expressions rather than a DOM parser.
- **Context.** The timetable import parses a file a user supplies — the most dangerous
  input the application accepts.
- **Alternatives.** A general-purpose spreadsheet library; or dropping xlsx and
  accepting CSV only.
- **Reason.** The reader refuses a file over `LIMITS.importFileBytes` (2 MiB), caps the
  entry count at 64, caps any single decompressed entry at 8 MiB and the total at
  16 MiB, caps cells at `LIMITS.importRows * 32`, and ignores every entry it does not
  need — so an embedded macro, image or external link is never inflated. `decodeXmlText`
  resolves only the five predefined entities and numeric character references; no DTD,
  external entity or custom entity is honoured. The matching writer
  ([worker/sheets/write.ts](../worker/sheets/write.ts)) prefixes any value starting
  `=`, `+`, `-`, `@`, tab or carriage return with a single quote in **both** the CSV and
  the xlsx path, and writes every cell as an inline string so `007` does not become `7`
  on a round trip. See [ADR-009](adr/ADR-009-own-xlsx-reader.md).

### 9.8 Capability flags instead of per-use configuration checks

- **Decision.** `readConfig` in [worker/env.ts](../worker/env.ts) derives
  `{ database, ai, push }` once per request from the secrets actually present.
- **Context.** Optional services must be off until fully configured, and the app must
  degrade rather than fail.
- **Reason.** No route asks "is the key set?"; each asks `capabilities.ai` or
  `capabilities.push`. A half-configured service — a VAPID public key with no private
  key — is uniformly treated as off rather than failing at the moment of use.
  `AI_ENABLED=false` is an explicit kill switch: `ai` is false regardless of the key.

### 9.9 Form-first assistant that returns drafts only

- **Decision.** Nothing in [worker/routes/ai.ts](../worker/routes/ai.ts) writes to
  `lessons` or `quizzes`. Generation returns a validated draft; the teacher saves it
  through the ordinary endpoints.
- **Reason.** "A teacher must approve before use" becomes structural rather than a
  flag — there is no code path from a generation to a stored row. See
  [ADR-005](adr/ADR-005-form-first-assistant.md).

### 9.10 No student records

- **Decision.** There is no student table and no student identity column anywhere in
  the schema. Results are class-level: `quiz_results` stores `present_count` and
  `average_percent`, and `quiz_question_results` stores per-question correct and
  incorrect counts.
- **Reason.** A scope decision, recorded in
  [ADR-004](adr/ADR-004-no-student-records.md), not an omission. The push payload is
  likewise generic — [worker/scheduled.ts](../worker/scheduled.ts) sends a fixed string
  with no lesson title or class name, because a push payload is stored by the browser's
  push service and shown on a lock screen.

---

## 10. Performance and scalability

Honest about what the free tiers allow, and where the real ceilings are.

**What scales without thought.** Static assets are served from Cloudflare's edge
through the `ASSETS` binding. The Worker itself is stateless and the JWKS cache in
[worker/auth.ts](../worker/auth.ts) is a module-scope map with a 10-minute TTL — a
best-effort, per-isolate optimisation, not shared state anything depends on. A cold
isolate simply fetches the key set again. JWT signatures are verified locally with
WebCrypto, so the common case costs no network round trip to Supabase Auth.

**Where the round trips are.** Every authenticated request makes at least two calls to
Supabase: the rate-limit RPC and the membership lookup, before the handler's own
queries. The membership lookup is not cached anywhere; that is deliberate, because
caching it would reintroduce the window during which a suspended teacher still has
access. A typical read is therefore three PostgREST calls.

**Queries that are bounded on purpose.** `loadTeachingDays` in
[worker/routes/schedule.ts](../worker/routes/schedule.ts) issues four parallel queries
plus a lesson query for a whole range rather than per day, and refuses a span outside
0–120 days. Its row caps are 500 slots, 500 exceptions, 200 calendar days, 200 extra
periods and 500 lessons. `GET /api/review` similarly reads 500 topics, 300 class logs,
300 results and 200 carry-forwards and aggregates in the Worker. `GET /api/admin/usage`
reads up to 2000 `ai_usage` rows and counts them in JavaScript. These are correct for
one school; they are not correct for a very large one, and each would need a Postgres
aggregate instead.

**Known inefficiency.** `readQuota` in
[worker/ai/service.ts](../worker/ai/service.ts) counts today's usage by selecting ids —
up to 1000 for the teacher and 5000 for the workspace — and taking `.length`. With a
workspace limit capped at 2000 per day by the `workspaces` CHECK constraint, the
workspace read can be truncated by its own `limit: 5000` only in pathological cases,
but it is still a row fetch where a count would do. The authoritative counting for a
quota decision happens inside `app_ai_reserve`, so this affects only the display
banner.

**Pagination.** Every list endpoint takes `limit` and `offset` through
`ListQuerySchema` ([shared/api.ts](../shared/api.ts)), with `limit` capped at
`LIMITS.pageSize` (100) and defaulting to 50, and `offset` capped at 100 000. Offset
pagination degrades on large offsets; at this scale it does not matter. Several
endpoints do not paginate at all and use a fixed cap instead: `/api/terms` (50),
`/api/quotes` (100), `/api/slots` (500), `/api/calendar` (200),
`/api/carry-forward` (100), `/api/admin/teachers` (200), `/api/admin/audit` (200).

**Payload and input ceilings.** JSON bodies are capped at 512 KiB in
[worker/http.ts](../worker/http.ts). `LIMITS` in
[shared/constants.ts](../shared/constants.ts) sets the rest: 4000 characters of AI
context, 20 000 per section body, 5 MiB per attachment, 2 MiB and 2000 rows per import,
50 quiz questions, 200 offline lessons.

**Free-tier limits that will actually bite.**

- *AI provider.* The comment in [worker/ai/gemini.ts](../worker/ai/gemini.ts) records
  that Google's published free-tier figures for Flash models were reduced substantially
  and were reported around 20 requests per project per day as of 2026-11-26, with
  per-minute limits as well, and that Google does not guarantee free limits. The
  application therefore hardcodes no provider figure. The operator sets the workspace
  quota; the defaults in
  [supabase/migrations/0001_core.sql](../supabase/migrations/0001_core.sql) are 25 per
  teacher per day and 60 per workspace per day, and the `ai` rate limit is 10 per
  minute. A provider `429` is surfaced as a clean `ai_quota_exhausted`, not an error.
- *Supabase Storage.* `LIMITS.attachmentBytes` is 5 MiB, matched by the bucket's
  `file_size_limit` in
  [supabase/migrations/0007_storage.sql](../supabase/migrations/0007_storage.sql); the
  comment notes the free plan's 1 GB total.
- *Supabase Auth email.* `POST /api/admin/invites` treats a failed invitation email as
  expected on a free project and returns `emailSent: false` with an owner-assisted next
  step, rather than claiming an email is on its way
  ([worker/routes/admin.ts](../worker/routes/admin.ts)).
- *Free-tier database size.* `app_prune_ephemeral`, called on every cron tick, deletes
  expired `ai_requests` and `import_previews`, `rate_limits` rows older than two hours,
  and `reminder_runs` older than 90 days.
- *Cron frequency.* The sweep runs every 15 minutes and processes at most 50
  workspaces, 200 subscriptions and 200 members per workspace per tick.

**No paid escalation path is wired in.** The AI quota columns are capped at 500 per
teacher and 2000 per workspace by CHECK constraints, and
`UpdateSchoolSettingsSchema` enforces the same bounds. Nothing in the application
raises a limit beyond those, and there is no billing integration anywhere in the
repository.

---

## 11. Failure scenarios

What the code actually does. Each row is the implemented behaviour, not an intention.

### Database unavailable or unreachable

- **Before dispatch.** If `SUPABASE_URL` or `SUPABASE_ANON_KEY` is missing,
  `capabilities.database` is false and [worker/index.ts](../worker/index.ts) throws
  `feature_not_configured` → `503` for every authenticated route. `/api/health` and
  `/api/config` still answer, with `status: 'unconfigured'`.
- **Rate limiter.** `enforceRateLimit` catches any failure, calls `log.exception` with
  `note: 'limiter unavailable, allowing'`, and **returns** — the request proceeds
  unlimited rather than being refused.
- **Membership lookup.** A non-OK response from PostgREST raises
  `upstream_unavailable` → `503` with the message "A service this depends on is
  unavailable. Please try again shortly."
- **Any other query.** `createClient` in [worker/supabase.ts](../worker/supabase.ts)
  wraps `fetch` and converts a network error or a 10-second timeout into
  `upstream_unavailable`. A PostgREST `401`/`403` becomes `forbidden`, `409` becomes
  `already_exists`, `404` becomes `not_found`, and anything else becomes
  `internal_error`. The PostgREST body — which can contain SQL fragments and column
  names — is read into the server-side `detail` only and never returned to the client.
- **Client.** [src/lib/api.ts](../src/lib/api.ts) marks `upstream_unavailable` and any
  `status >= 500` as `retryable`, so the UI can offer "try again". Material already in
  IndexedDB keeps working; the service worker serves the shell.
- **Audit writes.** `audit()` never throws. A failure is logged with
  `note: 'audit write failed'` and the administrative action it accompanies still
  succeeds.

### AI provider down

- `generate` in [worker/ai/gemini.ts](../worker/ai/gemini.ts) returns
  `{ status: 'error', reason: 'http_<status>' }` or `fetch_<ErrorName>`. The provider's
  error body is deliberately not read into any field that is logged or returned,
  because it can echo the prompt.
- `runAiRequest` calls `finish('error', null, latency)` — which records the attempt in
  `ai_usage` with `status = 'error'` but stores no response — and throws
  `ai_unavailable` → `503`, message: "The AI assistant is unavailable right now. You
  can still write the lesson yourself."
- A timeout (45 s, `AbortSignal.timeout`) returns `status: 'timeout'`, records
  `'timeout'`, and throws `ai_timeout` → `504`.
- Malformed, blocked, truncated or empty output returns `invalid_output` and throws
  `ai_invalid_output` → `502`, message: "The AI returned something unusable. Try again
  or write the section yourself."
- Everything else keeps working: planning, the lesson editor, quizzes, Class Mode,
  imports, exports and offline material do not route through the provider.
- **Not configured, or switched off.** With no `GEMINI_API_KEY`, or with
  `AI_ENABLED=false`, `capabilities.ai` is false. `GET /api/ai/quota` returns
  `{ available: false, reason: 'not_configured', quota: null }` instead of an error, and
  the three generation endpoints throw `feature_not_configured` → `503`. A provider
  named in `AI_PROVIDER` but not implemented also raises `feature_not_configured` —
  there is no silent fallback to a different, possibly paid, provider.

### AI quota exhausted

Three distinct exhaustion paths, all ending in `429 ai_quota_exhausted` with
`Retry-After: 3600` set by `errorResponse` in [worker/http.ts](../worker/http.ts), and
the message "The free daily AI limit has been reached. Planning, editing and saved
lessons still work."

1. **Per-teacher.** `app_ai_reserve` returns `teacher_quota` when today's `ai_usage`
   count for that user reaches `workspaces.ai_per_teacher_per_day`. No provider call is
   made.
2. **Per-workspace.** The same function returns `workspace_quota` against
   `ai_per_workspace_per_day`. Both counts are taken **after** the workspace row is
   locked `FOR UPDATE`, so two simultaneous requests cannot both read "24 used" and both
   proceed past a limit of 25.
3. **The provider's own cap.** A `429` from Gemini becomes `status: 'quota'`;
   `runAiRequest` records the attempt as `error` and throws the same
   `ai_quota_exhausted`.

A retry of an already-answered submission does not consume a second unit: the same
`idempotencyKey` with the same request hash returns `replay`, and the stored response is
returned with `replayed: true`. A reused key with a *different* hash is refused as
`key_reused` → `400` rather than returning the wrong answer. A failure between the
provider call and `app_ai_complete` leaves a `pending` row, which blocks that exact key
until `expires_at` (24 hours) and is then swept — deliberately fail-closed, trading one
unusable retry against double-spending a small quota.

The quota rate limit (`ai`: 10 per 60 s) is separate and produces `rate_limited` →
`429` with `Retry-After: 60`.

### Push not configured

- `capabilities.push` is true only when all three of `VAPID_PUBLIC_KEY`,
  `VAPID_PRIVATE_KEY` and `VAPID_SUBJECT` are present. A partial configuration is
  treated as unconfigured, not as a runtime error at send time.
- `GET /api/config` returns `vapidPublicKey: null`, so the client never attempts to
  subscribe.
- `GET /api/push/status` returns `{ available: false, subscriptions: [] }` — a normal
  `200`, not an error.
- `POST /api/push/subscribe` throws `feature_not_configured` → `503`.
  `DELETE /api/push/subscribe` has no capability check and always works, so an existing
  subscription can be removed after push is switched off.
- `runReminderSweep` still runs `app_prune_ephemeral` — housekeeping must not depend on
  push — then logs `note: 'push not configured, sweep skipped'` at debug level and
  returns.
- **Expired subscription.** When `sendPushNotification` reports `expired` (the push
  service returned 404 or 410), the row is set `enabled = false` rather than retried
  forever. Any other failure increments `failure_count` and sets
  `enabled = failures < 10`, so a persistently failing endpoint is retired after ten
  attempts. Either way the `reminder_runs` row is updated from the optimistic `'sent'`
  to `'failed'` with the HTTP status in `detail`.
- **Suspension.** The sweep joins against `memberships` with `status = 'active'` and
  skips any subscription whose user is not in that set, so suspension silences reminders
  without a separate cleanup step.
- **Overlapping cron runs.** `app_claim_reminder` inserts into `reminder_runs` with
  `ON CONFLICT (subscription_id, run_date) DO NOTHING` and returns whether this caller
  inserted the row, so exactly one invocation sends each reminder however many fire.

### Supabase project paused after seven days of inactivity

This is the free-plan behaviour, and the application has **no code that detects it, warns
about it, or resumes the project**. There is no health poller, no "project paused"
error code and no scheduled keep-alive — the `*/15 * * * *` cron calls
`app_prune_ephemeral`, which does touch the database, but that is housekeeping, not a
documented keep-alive mechanism, and it is not described as one anywhere in the code.

What a user actually experiences while the project is paused:

- Requests to PostgREST fail or time out. `createClient` converts them to
  `upstream_unavailable` → `503`, so almost every API call returns "A service this
  depends on is unavailable. Please try again shortly." with `retryable: true`.
- Sign-in fails, because [src/lib/auth.ts](../src/lib/auth.ts) talks to Supabase Auth
  directly. An existing, unexpired access token still verifies locally if the JWKS
  endpoint is reachable from the Worker's cache, but the membership lookup that follows
  fails, so the request still ends as `503`.
- `/api/health` returns `status: 'ok'` regardless, because it only reports whether the
  **variables** are configured — it makes no database call. An uptime check pointed at
  `/api/health` will therefore not notice a paused project.
- The PWA shell still loads from the precache, and material already downloaded to
  IndexedDB is still readable in Class Mode and Downloads.
- Each cron tick logs `note: 'prune failed'` through `log.exception`.

Resuming the project is a manual action in the Supabase dashboard. Nothing in this
repository automates it.
