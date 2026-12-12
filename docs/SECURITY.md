# LessonWell — Security

LessonWell is a private, invite-only workspace for the teachers of one school. It is a
React PWA served by a single Cloudflare Worker that also serves `/api`, with Supabase
(Postgres with row-level security, Auth, and a private Storage bucket) as the only data
store, and Gemini as the only AI provider, called exclusively from the Worker.

This document describes the posture as **implemented**, and cites the file that
implements each claim. Where something is configuration held outside this repository
(a Supabase dashboard setting, a Cloudflare secret) that is stated plainly rather than
asserted as done. The companion document `docs/SECURITY_AUDIT.md` grades the same
ground against 54 named checks and records what is partial or absent.

The governing rule for both documents: **if the code, setting, configuration, test or
log that proves a guardrail exists cannot be pointed at, the guardrail is treated as
missing.**

Line numbers are accurate as of 2026-11-27 against a working tree that was being actively
edited. Where a line has moved, the symbol, policy or route name beside it is the stable
anchor — search for that rather than trusting the number.

---

## 1. Authentication

### Identity provider

Authentication is delegated entirely to Supabase Auth. The browser talks to Supabase
Auth directly (`src/lib/auth.ts`, `getSupabase()`), which owns magic-link callbacks,
token refresh and cross-tab session synchronisation. The Worker never issues, refreshes
or stores a session; it only verifies the access token presented on each request
(`worker/auth.ts`).

The Supabase client is created with `flowType: 'pkce'` (`src/lib/auth.ts:72`), so the
magic-link exchange is not vulnerable to code interception.

### Invite-only, no public registration

There is no sign-up screen and no server path that creates an account for a stranger:

- Magic-link sign-in passes `shouldCreateUser: false` (`src/lib/auth.ts:105`), so a
  link is only ever sent to an address that already has an account.
- An account is created only by the Super Admin invitation endpoint
  (`POST /api/admin/invites`, `worker/routes/admin.ts:61`), which calls Supabase Auth's
  admin `/auth/v1/invite` with the service-role key. That endpoint requires
  `requireSuperAdmin()` first (`worker/routes/admin.ts:62`).
- The very first Super Admin is created out-of-band by
  `scripts/bootstrap-super-admin.mjs`, a command the owner runs from their own machine
  with the service-role key. There is deliberately **no endpoint** in the deployed
  application that can create a Super Admin.
- When a user first appears in `auth.users`, the trigger `app_handle_new_user()`
  creates their profile. It claims an outstanding invitation for that address **only once
  `email_confirmed_at` is set**, on insert or on the later confirmation
  (`supabase/migrations/0039_claim_on_confirmation_and_no_class_delete.sql`). The client
  never writes to `memberships`. Tested against PGlite, not a live project.

> **Found NOT done on the live project, 2026-11-30.** The deployed Supabase
> project had `disable_signup = false` and `mailer_autoconfirm = true`, read from
> its own `/auth/v1/settings`. The anon key is public by design, so the chain was:
> read the key from `GET /api/config`, sign up as a *pending invitee's* address,
> have it auto-confirmed with no proof of the inbox, then `POST
> /api/claim-invitation` and hold that teacher's membership — lessons, quizzes
> **with answer keys**, and class results. A school's invited addresses are often
> guessable, so they were the whole secret. Migration 0011 now requires a
> confirmed address before an invitation can be claimed, which removes the last
> step the database can see; **turning the signup setting off is still the
> decisive fix and only the operator can do it.** Invitations do not depend on
> that setting: `POST /api/admin/invites` creates the account through the
> service-role `/auth/v1/invite` endpoint.

Operator responsibility: Supabase's own **"Allow new users to sign up"** setting must be
disabled in the project's Auth configuration. The client-side `shouldCreateUser: false`
and the absence of a registration screen make casual sign-up impossible, but the
provider-level switch is the authoritative control and it is not verifiable from this
repository.

### Password and recovery

Passwords are optional for magic-link users. A teacher may sign in by magic link
(`signInWithMagicLink`) or by password (`signInWithPassword`), and may set a password
from Settings (`setPassword`). Someone arriving from an invitation or reset link is asked
to choose one. Password strength, reset-link expiry, one-time use and email rate limits
are Supabase Auth settings; this repository contains no password hashing.

### Invitation and reset links

These links are requested without a PKCE challenge, so the session arrives in the URL
fragment (`src/lib/auth-links.ts`, `src/lib/auth.ts`):

- The tokens are read and removed from the address bar before the app starts, and held
  in memory only. The browser's history may still have recorded the visited address.
- Only `type=invite` and `type=recovery` are accepted. The type proves nothing, so the
  token is checked with the auth server and **nothing is stored until the person presses
  Continue as <address>**. This is the defence against a link carrying somebody else's
  session, and against a link silently replacing whoever is signed in.
- An account with an authenticator is asked for its code before the password can be
  changed.
- A reset link works on any device, so whoever can read the email can use it.

None of this has been exercised with real email from a live project.

Provider error messages are rewritten before a teacher sees them
(`friendlyAuthMessage`, `src/lib/auth.ts:132-147`) so that "no such user" and "signups
not allowed" both become *"If that address has an account, a sign-in link is on its
way."* — the sign-in form does not confirm whether an address has an account.

### Multi-factor authentication

TOTP is optional. For an account that has enrolled a factor, privileged administration
actions require a session that used it (`requirePrivileged`, `worker/auth.ts`, which
raises `mfa_required`). An account with no factor is not refused, so enrolling the Super
Admin is still an operator step. Treat the Cloudflare account that holds the Worker
secrets and the Supabase account that holds the service-role key as the two
highest-value credentials; both should have MFA enabled at the provider.

### Suspension and sign-out

Suspension is a database state, not a token revocation (see §2). Sign-out releases this
device's push subscription, clears that account's offline downloads and the offline
startup record, and asks Supabase to end the session (`signOut`, `src/lib/auth.ts`). If
that request cannot be made, the local session is removed anyway; other devices then stay
signed in and this session's refresh token is not revoked on the server.

### Reading or signing in as a teacher

Two different things, both owner-only, both audited, and worth keeping distinct:

- **View as** (`GET /api/admin/view-as/:id`) — read-only. A summary of a teacher's
  timetable, lesson titles and statuses, syllabus progress and results, built from the
  service role with the trash and lesson/quiz body deliberately excluded (security
  check 9's reasoning). No session is created and no write path exists;
  `viewAsClient` throws on insert, update, delete and rpc.
- **Sign in as** (`POST /api/admin/teachers/:id/impersonate`) — a real session. Only an
  active teacher may be the target, never a colleague of equal or higher rank; MFA is
  required to the same degree as appointing an administrator
  (`requirePrivileged`); the target's email is resolved from `auth.users`, never
  from the body; a GoTrue admin-generated magic-link token is returned to the
  caller directly and never emailed, so the teacher is not notified before the fact.

The trade-off that makes "Sign in as" different from "View as" is deliberate and worth
stating plainly: because it is a genuine sign-in, not a simulation of one, every request
made during it carries the teacher's own token. There is no principal in that request
that says "an administrator is behind this" — so beyond the one audit entry written when
the session STARTS (`teacher.impersonate_start`), the usual per-action audit trail cannot
distinguish what the teacher did from what was done as the teacher during that window.
Ending the session (the banner's button, or any "Sign out" reached while it is active)
restores the administrator's own session on that device and touches neither account's
offline downloads or push subscription — `src/lib/auth.ts`'s `beginImpersonation` /
`stopImpersonation`, and the account-switch guard in `src/lib/app-state.tsx`, which
recognises an impersonation in progress and does not run its usual wipe for it.

---

## 2. Authorisation model

### Two steps, never collapsed into one

Every authenticated request passes through exactly two separate steps, resolved in
`worker/auth.ts` and invoked from the dispatcher before any handler runs:

1. **Authenticate** — `authenticate()` (`worker/auth.ts:210`). Proves the bearer token
   is a real, current Supabase JWT: signature verified locally against the project's
   JWKS for ES256/RS256 or the legacy HS256 secret, with the algorithm read from an
   **allowlist** (`ALLOWED_ALGS`, `worker/auth.ts:25`) rather than used to select a
   verification method from the token itself. `exp`, `iat` skew, `iss` prefix,
   `aud === 'authenticated'` and a UUID-shaped `sub` are all checked
   (`worker/auth.ts:226-251`). Tokens longer than 8 KiB are rejected before parsing.
2. **Authorise** — `loadMembership()` (`worker/auth.ts:268`). Reads the caller's
   **current** membership row from the database on **this** request, using the
   caller's own token so RLS applies. `suspended` raises `account_suspended`; anything
   other than `active` raises `not_a_member`.

Step 1 is directly tested: `tests/unit/auth.test.ts` runs 22 cases against
`authenticate()`, minting real ES256 and HS256 tokens and serving a real JWKS through a
stubbed `fetch`, covering `alg: none`, an algorithm outside the allowlist, a key offered
under the wrong algorithm, a tampered payload, a foreign signature, expiry, forward
`iat`, wrong issuer, wrong audience, a malformed subject, and an unreachable JWKS
endpoint — which fails closed rather than admitting the request.

`requirePrincipal()` (`worker/auth.ts:306`) runs both, and `worker/index.ts:131` calls
it in the dispatcher *before* selecting a handler. A route handler therefore cannot be
written that forgets to authenticate: the only way to be reached is through that path
(`worker/context.ts` documents the same invariant in the type).

### The one deliberate exception

`POST /api/claim-invitation` (`worker/routes/core.ts`, in `registerPublicRoutes`) is the
single route that performs step 1 without step 2, and it has to be: it exists for a
teacher who has an account but **no membership yet**, so `loadMembership()` would reject
them before they could claim the invitation that would give them one. The route therefore
calls `authenticate()` directly, rate-limits on the `admin` bucket keyed
`claim:<userId>`, and delegates the decision to `app_claim_invitation()`
(`supabase/migrations/0008_invitation_claim.sql`).

That function is written so the exception is safe. It takes **no arguments**: the user is
`auth.uid()` and the email address is read from `auth.users` for that id, never from the
caller — so, as its comment at lines 38-39 says, "a user cannot claim an invitation
addressed to somebody else". It matches only an outstanding `invited` row whose
`invited_email` equals that verified address, it is idempotent, and it is revoked from
`public` and `anon` and granted only to `authenticated` (lines 84-85). Proven by
`tests/integration/rls.test.ts:376-431`: an invitee claims successfully, a second call
claims nothing, an outsider with no invitation claims nothing and still sees nothing, and
an anonymous caller is refused.

Why this route exists at all is documented in the migration header: `app_handle_new_user`
is attached to `INSERT on auth.users`, so for an address that **already** had an account
the trigger has already fired and will never fire again, leaving the membership `invited`
with a null `user_id` forever and the teacher stuck at "No workspace found".

The handler forwards the **user's own** verified token, through
`preMembershipClient(token, env)` (`worker/supabase.ts:210-215`), so `auth.uid()` inside
the function is the caller's id and RLS applies to them as it always would. That is the
only safe shape: the function's security rests entirely on deriving identity from
`auth.uid()`, so passing a user id as a parameter to make it work would turn this into an
impersonation endpoint. `preMembershipClient` carries an explicit warning against reuse —
skipping the membership check is the whole point of it, and that check is what makes
suspension effective.

*An earlier revision of this route called the function with `serviceClient()`, whose
service-role key carries no `sub` claim; `auth.uid()` was therefore NULL and the route
returned `claimed: false` on every call. It failed closed — a NULL uid matches no
invitation — but the repair path a teacher is meant to use was inert. Fixed on
2026-11-27.*

### Roles and membership

Two roles only (`shared/constants.ts:17`, mirrored by the `app_role` enum in
`supabase/migrations/0001_core.sql:14`):

| Role | May do |
| --- | --- |
| `teacher` | Create, read, update and delete **their own** lessons, quizzes, results, class logs, tasks, classes, topics, schedule and attachments; read workspace reference data (terms, calendar, quotes, the shared subject catalogue); read resources another teacher has explicitly shared. |
| `super_admin` | Everything a teacher may do with their own content, **plus** manage memberships (invite, revoke, suspend, reactivate), school settings, AI ceilings, the shared subject catalogue, terms and calendar, and read the audit log and aggregate AI usage. |

A Super Admin is deliberately **not** a superuser over teaching content. They cannot
read another teacher's lessons, class logs or quiz results — asserted by
`tests/integration/rls.test.ts:138-142`.

`memberships` has **no insert, update or delete RLS policy at all**
(`supabase/migrations/0006_rls.sql:86-98`). Role and status can therefore only change
through the service-role admin endpoints, which check the caller is a Super Admin and
write an audit event. Self-promotion has no SQL path: a teacher's attempt to insert a
`super_admin` row is denied, and an `UPDATE memberships SET role = 'super_admin'`
silently affects nothing (`tests/integration/rls.test.ts:154-170`). There is no
role-change endpoint in the Worker at all — `worker/audit.ts:24` declares a
`teacher.role_change` action that currently has no call site.

Super Admin protections in `worker/routes/admin.ts`: an admin cannot suspend their own
account (line 204) and the last active Super Admin cannot be suspended (lines 207-219).

### The two database clients

`worker/supabase.ts` exposes a deliberate asymmetry:

- **`userClient(principal, env)`** (line 185) sends the teacher's own JWT. RLS evaluates
  every query as that teacher. This is used for **all** ordinary data access, so a
  route with a logic bug still cannot read another teacher's rows.
- **`serviceClient(env)`** (line 196) sends the service-role key, which **bypasses RLS**.
  Its only call sites are: membership administration (`worker/routes/admin.ts`), the
  invitation claim (`worker/routes/core.ts` — see the exception above, and §11 item 1 for
  why this one is also a defect), audit
  writes (`worker/audit.ts:82`), rate-limit counters (`worker/ratelimit.ts:59`), AI
  quota reservation and completion (`worker/ai/service.ts:98`, `:249`), the scheduled
  reminder sweep (`worker/scheduled.ts:60`, `:71`), and Storage URL signing
  (`worker/routes/resources.ts:263`, `:311`, `:350`). Each call site establishes
  authorisation itself first and scopes its own queries by the caller's own
  `workspace_id`, never one taken from the request.

A third, `preMembershipClient(token, env)` (`worker/supabase.ts:210-215`), sends the
user's own token for the single pre-membership path described above. It holds no elevated
privilege; it exists only because `userClient` requires a `Principal`, and therefore a
membership, which that path does not yet have.

All three clients refuse an unfiltered `UPDATE` or `DELETE` (`worker/supabase.ts:159`,
`:172`): RLS would narrow it to the caller's rows anyway, but a bug that wipes one
teacher's data is still a bug.

### Database-side enforcement

RLS is enabled on all 28 application tables (`supabase/migrations/0006_rls.sql:22-50`),
`force row level security` is additionally set on the five most sensitive
(`:55-59`) so a future migration running as table owner cannot quietly bypass the
model, and `rate_limits`, `ai_requests` and `reminder_runs` are revoked from `anon` and
`authenticated` entirely (`:62-64`). The owner-scoped policies for the fourteen
teacher-owned tables are **generated in a loop** (`:139-171`) rather than retyped,
because one mistake in a hand-copied policy is a cross-teacher leak.

The privileged Postgres functions (`app_rate_limit_hit`, `app_ai_reserve`,
`app_ai_complete`, `app_claim_reminder`, `app_prune_ephemeral`) are revoked from
`public`, `authenticated` and `anon` and granted only to `service_role`
(`supabase/migrations/0005_operations.sql:368-378`). The three functions an ordinary
teacher may call here — `app_claim_invitation`, `app_shared_lesson` and `app_shared_quiz` —
are revoked from `public` and `anon` and granted to `authenticated` only
(`supabase/migrations/0008_invitation_claim.sql:84-85`,
`supabase/migrations/0009_shared_content_sanitised.sql:118-121`); each is
`security definer` with a pinned `search_path` and derives everything it needs from
`auth.uid()` rather than from an argument.

Later additions follow the same pattern: `app_claim_reminders` and
`app_record_push_results` are granted to `service_role` only, and
`app_release_push_endpoint` (granted to `authenticated`) deletes another account's row for
a browser only when the caller presents its endpoint and both keys
(`0040_reminder_budget.sql`). `DELETE` and `TRUNCATE` on `classes` are revoked from
`authenticated` and `anon`, because a class delete cascades to its records (`0039`).

**Reading the policies as a whole.** `0006_rls.sql` is still the single place to read the
access model, but two of its policies are superseded: `0009_shared_content_sanitised.sql`
drops `lessons_select_shared` and `quizzes_select_shared` and replaces the row grants with
redacting functions, and it replaces `resources_insert_own` and `resources_update_own`
with versions that check referenced ownership. `0008_invitation_claim.sql` adds the one
function that can turn a non-member into a member. Read 0006, then 0008 and 0009, in that
order.

---

## 3. Secrets

### What is a Worker secret

Set with `wrangler secret put <NAME>`. Never in `wrangler.jsonc`, which carries an
explicit comment to that effect (`wrangler.jsonc`, the block above `triggers`):

| Secret | Purpose | Blast radius if leaked |
| --- | --- | --- |
| `SUPABASE_SERVICE_ROLE_KEY` | Bypasses RLS. Membership administration, the invitation claim, audit writes, quota, rate limits, Storage signing, cron. | **Total.** Read and write of every row and every private file. Treat as a root password. |
| `GEMINI_API_KEY` | Server-side AI calls. | Provider quota abuse and billing exposure at Google. |
| `GROQ_API_KEY`, `GROQ_API_KEY_FALLBACK` | Server-side AI calls. | Provider quota abuse. |
| `AI_KEY_SECRET` | Seals teachers' own provider keys. **Not in any backup**: keep a copy; if lost or changed, each teacher must enter their key again. | With the database or a backup, those keys could be opened. |
| `SUPABASE_JWT_SECRET` | Legacy HS256 token verification only. | Tokens could be forged. |
| `VAPID_PRIVATE_KEY` | Signs Web Push JWTs. | Ability to send push notifications to enrolled devices. |
| `VAPID_SUBJECT` | Contact address in the VAPID JWT. | Low; an address disclosure. |
| `SUPABASE_URL` | Project origin. | Low; it is also served publicly at `/api/config`. Held as a secret for operational tidiness, not confidentiality. |
| `SUPABASE_ANON_KEY` | Publishable key; also the HS256 verification secret for legacy projects. | Low on its own — it grants only what RLS allows — but for an HS256 project it is also the token-verification secret, so it should still be rotated with care. |

### What is public

Three values, and only these three, reach the browser — served by `GET /api/config`
(`worker/routes/core.ts`, the `/api/config` handler):

- `SUPABASE_URL`
- `SUPABASE_ANON_KEY` (the publishable key; it grants nothing on its own because every
  table is behind RLS)
- `VAPID_PUBLIC_KEY`, and only when all three VAPID values are configured

The service-role key, the Gemini key and the VAPID private key are not in that object
and are not referenced anywhere under `src/`. Verified against the built bundle: a
search of `dist/client/assets/*.js` and `dist/client/sw.js` for `SERVICE_ROLE`,
`GEMINI_API_KEY`, `VAPID_PRIVATE`, `service_role`, any `eyJ…` JWT literal and any
`*.supabase.co` origin returns zero matches.

The client loads this configuration from the Worker at runtime rather than from
build-time environment variables (`src/lib/auth.ts:45`), so the deployed Worker is the
single source of truth for which project it talks to and a stale client cannot drift
from it.

### Rotation

No secret is cached beyond a request except the JWKS key set, which has a 10-minute TTL
in a module-scope map (`worker/auth.ts:82-83`) and is per-isolate, so a rotation
propagates within ten minutes without a redeploy.

1. **Service-role key** — rotate in Supabase (Project Settings → API), then
   `wrangler secret put SUPABASE_SERVICE_ROLE_KEY` and redeploy. Admin endpoints, the
   rate limiter, AI quota and the cron sweep are briefly unavailable in between; note
   that a rate-limiter outage **fails open** (§11). Rotate immediately if the key has
   ever been pasted into a chat, an issue, a log or a backup.
2. **Anon/publishable key** — rotate in Supabase, update the Worker secret, redeploy.
   Signed-in sessions survive; the client re-reads `/api/config` on next load. On a
   legacy HS256 project this also changes the token verification secret, so expect
   existing tokens to be rejected and teachers to sign in again.
3. **Gemini key** — issue a new key in AI Studio, `wrangler secret put GEMINI_API_KEY`.
   Setting `AI_ENABLED=false` is the documented kill switch (`worker/env.ts:67`) and
   leaves planning, editing and saved lessons working.
4. **VAPID pair** — regenerate with `node scripts/generate-vapid-keys.mjs`, set both
   secrets. Existing push subscriptions become invalid and teachers must re-subscribe;
   the sweep disables a subscription after a 404/410 or ten consecutive failures
   (`worker/scheduled.ts:190-211`).

A feature stays **off** until it is fully configured. `readConfig()`
(`worker/env.ts:59-84`) derives capability flags from the secrets actually present:
partial VAPID configuration is treated as unconfigured rather than as a runtime error
at send time, and no route asks "is the key set?" — each asks `caps.ai` or `caps.push`.

### Keeping secrets out of the repository

`.gitignore` excludes `.env`, `.env.*`, `.dev.vars`, `.dev.vars.*`, `*.pem`, `*.key`,
`*.keystore`, `*.jks`, `android.keystore`, `public/.well-known/assetlinks.json`,
`assetlinks.json`, the Bubblewrap/TWA packaging output (`twa-manifest.json`,
`app-release-*.apk`, `app-release-*.aab`), `backups/`, `*.dump` and `*.sql.gz`, while
allowing `.env.example`, `.dev.vars.example` and
`public/.well-known/assetlinks.example.json` back in. Neither
`.env` nor `.dev.vars` exists in the working tree. The two example files contain
placeholders only and say in their own first lines which of their contents are public.
Operational scripts read secrets from the environment, never print them, and mask any
value they must display (`mask()`, `scripts/lib/env.mjs:40`); `requireEnv()` names the
missing variable without echoing a value.

---

## 4. Environment variables

### Public — ships in the browser bundle or is served by `/api/config`

| Variable | Where | Notes |
| --- | --- | --- |
| `VITE_APP_NAME` | `.env.example`, build time | Product name; baked into the PWA manifest (`vite.config.ts:9`). |
| `VITE_APP_SHORT_NAME` | `.env.example`, build time | Manifest short name. |
| `VITE_SUPABASE_URL` | `.env.example`, build time | Despite the `VITE_` prefix this is not read by client code. `scripts/build-sw.mjs` uses it as a fallback for `SUPABASE_URL` when writing the CSP `connect-src` into `_headers`. The running client reads the URL from `/api/config`. |
| `VITE_SUPABASE_ANON_KEY` | removed | Had no consumer in the tree and was removed from `.env.example`. The publishable key reaches the browser from `/api/config`; it is safe to expose, because it grants only what RLS allows. |
| `APP_NAME` | `wrangler.jsonc` `vars` | |
| `SCHOOL_TIMEZONE` | `wrangler.jsonc` `vars` | Default `Asia/Kolkata`; per-workspace value in the database wins. |
| `AI_PROVIDER` | `wrangler.jsonc` `vars` | `gemini`. An unimplemented name is a configuration error, never a silent fallback to another provider (`worker/ai/service.ts:38-43`). |
| `AI_MODEL` | `wrangler.jsonc` `vars` | `gemini-3.5-flash-lite`. |
| `AI_ENABLED` | `wrangler.jsonc` `vars` | `"false"` is the kill switch. |
| `ENVIRONMENT` | `wrangler.jsonc` `vars` | Anything other than `development` is treated as production (`worker/env.ts:60`), so a missing value fails safe. |

`.env.example` opens with an explicit warning that everything in it is public and that
no service-role key, AI key or other secret belongs there.

### Private — Worker secrets, never served to a browser

| Variable | Required | Capability it gates |
| --- | --- | --- |
| `SUPABASE_URL` | Yes | `caps.database`. Also validated to be `https:` (`worker/env.ts:98-105`). |
| `SUPABASE_ANON_KEY` | Yes | `caps.database`. |
| `SUPABASE_SERVICE_ROLE_KEY` | Yes in practice | Admin endpoints, audit, rate limits, AI quota, cron, Storage signing. |
| `GEMINI_API_KEY` | No | `caps.ai`. Absent → the assistant is cleanly unavailable. |
| `VAPID_PUBLIC_KEY` | No | `caps.push` (all three required). |
| `VAPID_PRIVATE_KEY` | No | `caps.push`. |
| `VAPID_SUBJECT` | No | `caps.push`. |

Script-only, never read by the Worker: `DATABASE_URL` (direct Postgres connection used
by `scripts/db-migrate.mjs`, `scripts/backup.mjs`, `scripts/restore.mjs` and
`scripts/bootstrap-super-admin.mjs`).

`GET /api/health` (`worker/routes/core.ts`, the `/api/health` handler) reports which capabilities are
configured and, in development only, the **names** of missing variables. In production
it returns a count, never a name and never a value.

---

## 5. API security

### One origin, no CORS

The Worker serves the built PWA through the `ASSETS` binding and `/api` from the same
origin (`wrangler.jsonc` `assets` block with `run_worker_first: ["/api/*"]`;
`worker/index.ts:65-70`). **There is no CORS configuration in this codebase because
there is nothing to configure**: a same-origin request is not subject to the
cross-origin sharing rules at all, so no `Access-Control-Allow-Origin` header is ever
emitted and no permissive default can be inherited. `OPTIONS` is not among the accepted
methods (`worker/index.ts:89`) because same-origin requests never preflight. A
cross-origin caller gets no CORS grant and therefore cannot read any response.

This also removes the CSRF surface. The client authenticates with an `Authorization:
Bearer` header and sends `credentials: 'omit'` on every call
(`src/lib/api.ts:63`, `:78`, `:122`, `:137`). A cross-site form post or image tag cannot
attach an `Authorization` header, and there is no cookie for the browser to attach
automatically.

### Dispatch order

`worker/index.ts` resolves security concerns before application logic, in this order:

1. Security headers computed for every response, assets included (`:62`).
2. Non-`/api` paths go straight to static assets with those headers (`:65-70`).
3. Method allowlist: `GET`, `POST`, `PATCH`, `DELETE` only (`:89`).
4. Public routes — `/api/health`, `/api/config` and `POST /api/claim-invitation` (`:97`).
   The first two are unauthenticated; the third authenticates but deliberately does not
   authorise, because its caller has no membership yet (§2).
5. Route match on the authenticated router; an unmatched path returns 404, a
   wrong-method path returns the correct `Allow` set (`:111-121`).
6. `caps.database` check (`:123`).
7. **IP rate limit before any token work** (`:129`), so JWT signature verification
   cannot itself be used as a cost amplifier by an unauthenticated flood.
8. `requirePrincipal()` — authenticate and authorise (`:131`).
9. Per-user rate limit for the route class (`:132-137`).
10. Handler.

### Validation

Filter values sent to PostgREST are passed exactly as written (`encodeFilterValue`,
`worker/supabase.ts`): `URLSearchParams` does the URL encoding, and operators and column
names never come from a request. The `raw` operator, used to build `in.(…)`, must only be
given values from the code or the database.

Every mutating endpoint validates its body against a Zod schema in `shared/api.ts`
before anything else happens. Two properties hold across all of them:

- **Every schema is `.strict()`**, so an unknown key is an error rather than being
  silently ignored. That is the mass-assignment guard: a client cannot smuggle `role`,
  `workspace_id` or `owner_id` into an update by adding a field, because the whole
  request is rejected.
- **Ownership-bearing fields are absent from every write schema.** The server derives
  `workspace_id` from `principal.membership.workspaceId` and `owner_id` from
  `principal.user.userId`, never from the body. The database agrees independently: every
  write policy carries a `WITH CHECK` pinning `owner_id = auth.uid()`
  (`supabase/migrations/0006_rls.sql`, invariant 2).

Bodies are bounded before they are parsed: `readJson()` (`worker/http.ts:103`) requires
`application/json`, rejects a declared `content-length` above 512 KiB, and re-checks the
actual text length in case the header lied. Validation failures surface only the
schema's own messages, never the offending value (`parseOrThrow`,
`worker/http.ts:130-140`). Route parameters that must be identifiers are checked against
a UUID pattern before any database call (`requireUuid`, `worker/http.ts:243`). Hard
input bounds live in one place (`LIMITS`, `shared/constants.ts:71-91`) and the client
mirrors them only to give earlier feedback.

### Rate limits

Fixed-window counters in Postgres (`worker/ratelimit.ts`, backed by
`app_rate_limit_hit` in `supabase/migrations/0005_operations.sql:155-181`). The
increment and the read are a single `INSERT … ON CONFLICT DO UPDATE … RETURNING`
statement, so two concurrent callers cannot both observe the same pre-increment count.

| Bucket | Limit | Window | Applied at |
| --- | --- | --- | --- |
| `api` | 240 requests | 60 s | Per IP before authentication (`worker/index.ts:129`), and per user for `GET` (`:132`). |
| `write` | 90 requests | 60 s | Per user for `POST`/`PATCH`/`DELETE` (`limitFor`, `worker/index.ts:54`). |
| `admin` | 30 requests | 60 s | Per user on `/api/admin/*`, plus explicitly inside the invite, status and settings handlers. |
| `ai` | 10 requests | 60 s | Per user, inside each AI route (`worker/routes/ai.ts:180`, `:311`, `:404`). |
| `upload` | 12 requests | 300 s | Per user on attachment upload URLs (`worker/routes/resources.ts:220`) and spreadsheet import previews (`worker/routes/imports.ts:232`). |

The IP is taken from `CF-Connecting-IP`, which Cloudflare sets and a client cannot
forge; `X-Forwarded-For` is deliberately **not** consulted, because it is
attacker-controlled and would let one client occupy unlimited buckets
(`worker/ratelimit.ts:8-11`, `:39-41`).

A refusal returns `429` with `Retry-After: 60` (`worker/http.ts:28`). AI quota
exhaustion returns `429` with `Retry-After: 3600`.

**Known weakness:** the limiter fails **open**. If the counter cannot be reached — the
service-role key is unset, or Postgres is briefly unavailable —
`enforceRateLimit()` logs and returns rather than throwing
(`worker/ratelimit.ts:65-68`). Every limit in the table above, including the pre-auth IP
limit, silently disappears for the duration. The trade-off was chosen so a transient
database blip degrades rate limiting rather than the whole application; the residual
risk is recorded in §11.

### AI quota, on top of rate limits

Separate from rate limiting and enforced in the database, not in the Worker:
`app_ai_reserve` locks the workspace row before checking the submission key and
counting completed usage. Daily caps are off by default. The Super Admin can
configure school-wide and per-teacher caps. The authenticated API write throttle
and provider usage limits still apply.

**The bound is not strict under concurrency, deliberately.** Usage is counted from
`ai_usage`, which is written on *completion* (`app_ai_complete`), not on reservation. Two
requests with **different** idempotency keys submitted before either completes can
therefore both be allowed, briefly overshooting the limit. The alternative — counting
pending reservations — would lose a slot permanently to every crashed or abandoned
request, which on a 20-a-day free quota is the worse failure. The case that actually
matters, a double-tapped form, is still refused: a duplicate of the **same** submission
returns `in_flight`. This trade is asserted explicitly, with its reasoning, at
`tests/integration/quota.test.ts:217-234` — read that test rather than the more absolute
comment at `supabase/migrations/0005_operations.sql:186-188`.

Retries are idempotent: a stable `idempotencyKey` is required on every AI request
(`shared/api.ts:279`), and a repeat with the same request hash replays the stored
response instead of spending a second unit (`tests/integration/quota.test.ts:137-193`).
A key reused with *different* content is refused rather than answered wrongly.

### Error responses

One error vocabulary (`shared/errors.ts`). A client receives a stable `code`, a short
message written for a teacher, optional field-level messages produced only from the
project's own Zod schemas, and a `requestId` that correlates with a log line and
carries no information itself. Nothing derived from an exception, a PostgREST body, a
provider response or a file path ever reaches `message` — PostgREST error bodies in
particular often contain the failing SQL fragment, and are read into the server-side
`detail` only (`worker/supabase.ts:107-123`). The HTTP status is derived from the code,
so a route cannot accidentally answer `200` with an error body. Unhandled exceptions
become `internal_error` (500) with no detail (`worker/index.ts:166-173`).

---

## 6. Data protection

### Tenancy and ownership

Every application row carries `workspace_id`, and every RLS policy tests it. Teaching
content additionally carries `owner_id` and is private to that teacher. The product
launches as a single school, but the schema and the policies are multi-workspace
throughout (`supabase/migrations/0001_core.sql:40-41`).

### Scope decisions that remove risk rather than manage it

- **No student records.** There is no student table and no student identity column
  anywhere in the schema. Quiz results are **class-level only**: a denominator
  (`present_count`), an average and free-text notes
  (`supabase/migrations/0004_content.sql:80-99`). The AI system prompt also forbids
  including any pupil's name, mark or personal detail
  (`worker/ai/prompts.ts`, `BASE_SYSTEM` rule 6).
- **Sharing is structurally narrow.** `resource_shares` can only ever name a lesson,
  quiz, worksheet, link or file (`resources_target` check constraint,
  `supabase/migrations/0004_content.sql:194-200`). There is no row shape in which a
  `class_log` or a `quiz_result` can be shared, and neither table has any share policy,
  so "sharing a lesson leaked the class notes" has no implementation to go wrong.
  Proven by `tests/integration/rls.test.ts:207-271`, which checks that after a share
  the colleague's visible `class_logs`, `quiz_results` and `attachments` counts are all
  zero, and that unsharing revokes the read immediately.
- **A teacher may publish only their own work.** The `resources` insert and update
  policies require any referenced `lesson_id`, `quiz_id` or `attachment_id` to be owned by
  the caller (`supabase/migrations/0009_shared_content_sanitised.sql:135-188`), so
  knowing a colleague's lesson UUID is not enough to publish it. Proven by
  `tests/integration/rls.test.ts:413-458`. One gap remains on update — see §11 item 2.

### What a colleague actually receives when something is shared

Shared content is redacted **inside the database**, not by the API. Migration
`supabase/migrations/0009_shared_content_sanitised.sql` drops the two row-level share
policies and replaces them with `security definer` functions that return a sanitised copy:

- `app_shared_lesson(uuid)` (`:38-71`) removes the `assessment` and `teacher_notes`
  sections from `body.sections`, and drops `assumptions`.
- `app_shared_quiz(uuid)` (`:78-116`) removes the `answer` object from every question,
  keeping prompts, choices and order.

Both require `app_is_active_member(workspace_id)`, a real `resource_shares` join and,
since migration `0038`, `status = 'approved'`, so suspension, unsharing and a return to
draft take effect at once. The library row itself is hidden from colleagues unless its
lesson or quiz is approved (`app_library_material_approved`). Both functions are granted
only to `authenticated`. The routes fall back to them for a non-owner, including the two
presentation routes. For the owner's own material those routes refuse anything
unapproved (`lesson_not_approved`, `quiz_not_approved`).

This placement is the point. `/api/config` must give the browser the Supabase URL and the
anon key, because the client talks to Supabase Auth directly — so a teacher can query
PostgREST themselves, and anything enforced only in a route handler is advisory. Redacting
in the database means a direct PostgREST call returns the same payload the API does.
`tests/integration/rls.test.ts:272-412` asserts both that the raw rows are now unreadable
by a colleague and that the literal answer and teacher-note strings appear nowhere in the
sanitised output.

*Before this migration, `quizzes_select_shared` and `lessons_select_shared` granted
`SELECT` on the whole row, so sharing a quiz handed over its answer key to every active
member. Fixed on 2026-11-27.*

### Projector safety

What may appear on a classroom screen is decided by an **allowlist in the domain layer**,
not by a stylesheet (`shared/present.ts`). `PresentationLesson` has no field that could
hold teacher notes or assessment guidance — the two `teacherOnly` section kinds
(`assessment`, `teacher_notes`, `shared/lesson.ts:167-180`) are filtered out by
`PRESENTABLE_SECTIONS`. `PresentationQuestion` has no `answer` field at all;
`toPresentationQuiz()` reads the answer only to set a `hasAnswer` boolean. The reveal
action is a separate, teacher-initiated call to `/api/quizzes/:id/answers`, which
requires `owner_id = auth.uid()` (`worker/routes/quizzes.ts:112-130`).

A runtime assertion, `assertNoTeacherContent()` (`shared/present.ts:118`), walks the
payload for the keys `answer`, `rationale`, `teacher_notes`, `teacherNotes` and
`assessment` and throws if any is present. It runs in the Worker before a presentation
payload is served (`worker/routes/lessons.ts:118`, `worker/routes/quizzes.ts:103`) and in
`tests/unit/present.test.ts`.

**Two layers, not one.** This projection shapes the `/api/.../presentation` responses;
the row-level question of what a colleague may read at all is answered by the sanitised
functions above. Since migration 0009 both layers strip the same things, so the projector
payload is now redacted twice independently — once in SQL for a shared item, once in
`shared/present.ts` for every item.

### Offline data on the device

Downloaded classroom material lives in IndexedDB, not in the service worker cache
(`src/lib/offline.ts`). Every record's primary key is `${userId}:${kind}:${id}` and
every read filters by the current user, so on a shared phone teacher B cannot see
teacher A's downloads even before `clearAccount()` runs on sign-out. Answers are stored
under a separate record kind (`quiz_answers`) from the presentation payload, mirroring
the server's split, so a bug in the Class Mode read path cannot surface them. A
download is marked `ready` only after every part has been written **and read back**
(`saveForOffline`, `src/lib/offline.ts:153-184`).

The service worker (`src/sw.ts`) precaches the public app shell and nothing else. It has
**no fetch handler for `/api`**: the navigation fallback returns early for
`/api/` paths (`src/sw.ts:65`) and for cross-origin requests (`:63`). The build uses
`injectManifest` rather than `generateSW` for exactly this reason
(`vite.config.ts:16-23`) — a declarative runtime-caching rule is one regex away from
catching a private route. The only thing in Cache Storage is the same bundle an
anonymous visitor would be served.

So that the app can start with no connection, `localStorage` also holds one record with
the account id, language and public configuration, and no token, name or address
(`rememberForOffline`, `src/lib/auth.ts`). Suspension cannot be learnt by a device that
never reaches the server.

Push payloads are generic by design: the sweep sends a fixed title and body with no
lesson title or class name, because a push payload is stored by the browser's push
service and shown on a lock screen (`worker/scheduled.ts:155-163`).

### In transit and at rest

All external calls are HTTPS: `SUPABASE_URL` is validated to be `https:`
(`worker/env.ts:101`), push endpoints are rejected unless `https:`
(`worker/routes/core.ts`, the `/api/push/subscribe` handler, `worker/push/vapid.ts:47`), and the Gemini base URL is a
constant (`worker/ai/gemini.ts:20`). `Strict-Transport-Security` is set in production
and `upgrade-insecure-requests` is added to the CSP (`worker/http.ts:71`, `:83`).
Encryption at rest is Supabase's platform responsibility and is not verifiable from
this repository.

**Known weakness:** the operational scripts connect to Postgres with
`ssl: { rejectUnauthorized: false }` (`scripts/lib/env.mjs:57`,
`scripts/db-migrate.mjs:38`). The connection is encrypted but the server certificate is
not verified. See §11.

### Backups

A free Supabase project has no automatic backups, so `scripts/backup.mjs` is the only
copy that exists. It writes a JSON export per table, `accounts.json` (id, address and
whether confirmed; no password hash or token), the attachment files and a manifest, in
folders readable by their owner only. **The output is not encrypted** and must be
encrypted before it leaves the machine. `scripts/restore.mjs` never reads `.env.local`,
refuses to run without `--yes`, refuses a target that already holds workspaces unless
`--force` is given, refuses a Supabase URL that names a different project from the
database, and never overwrites a stored file. The tables are replaced in one
transaction; accounts and files are outside it.
`tests/integration/backup.test.ts` and `tests/unit/backup-restore.test.ts` cover this
against PGlite with Auth and Storage stubbed. A live Supabase connection and its APIs are
not covered.

`docs/BACKUP_RESTORE.md` carries the procedures the scripts cannot: encrypting the
archive with `openssl` or `age` (§3), the off-site copy (§3.4) and a required rehearsal
into a separate test project (§6).

---

## 7. Logging

Logging uses an **allowlist**, not a denylist of secret-looking keys
(`worker/log.ts:8-11`). A log entry carries a fixed set of named fields and anything
else a caller passes is dropped. A denylist would need updating every time a new field
appeared, and the cost of missing one is a teacher's lesson text or an API key in a log
aggregator.

### What is logged

Only the 25 fields in `ALLOWED_FIELDS` (`worker/log.ts:51-56`):

- `requestId`, `method`, `status`, `durationMs`, `code`
- `route` — the route **pattern** (`/api/lessons/:id`), never the concrete path, which
  can carry identifiers meaningful on their own
- `actor` — a 10-hex-character SHA-256 prefix of the user id (`actorRef`,
  `worker/log.ts:73`): enough to correlate two lines during an incident, not enough to
  be treated as an account identifier
- `workspace`, `role`
- AI observability: `aiProvider`, `aiModel`, `aiMode`, `aiStatus`, `aiLatencyMs`,
  `inputTokens`, `outputTokens`, `quotaDecision`, `teacherUsed`, `teacherLimit`,
  `workspaceUsed`, `workspaceLimit`
- Counters: `count`, `skipped`, `failed`
- `note` — a short, developer-written description, never interpolated with user input

`debug` lines are suppressed entirely in production (`worker/log.ts:95`).

### What is never logged

- **Secrets.** No field carries one, and no code path passes one.
- **Prompts, lesson text, quiz content, class notes, pupil data.** There is no field
  that could hold them.
- **Exception messages and stack traces.** `log.exception()` records only the error's
  constructor name (`worker/log.ts:107-113`) — enough to tell a `TypeError` from a
  network failure. The full error is printed in development only, where no real data is
  at risk.
- **Email addresses.** The invite handler deliberately records
  `status: 'email_sent' | 'email_unavailable'` in the audit entry and leaves the address
  to the membership row the entry points at (`worker/routes/admin.ts:121-125`).
- **Request and response bodies.** Nothing reads one into a log field.
- **Provider error bodies.** Gemini's error body can echo the prompt, so only
  `http_<status>` is kept (`worker/ai/gemini.ts:85-89`).
- **PostgREST error bodies** beyond a truncated server-side `detail` that is never
  returned to a client (`worker/supabase.ts:107-123`).

The `ai_usage` table stores counts, statuses and latencies only — no prompt, no lesson
text, no personal data (`supabase/migrations/0005_operations.sql:23`).

### Audit trail

Separate from logs and stored in the database. `audit_events` records actor, action,
target type, target id, outcome, timestamp and a small metadata object
(`supabase/migrations/0005_operations.sql:57-76`). Two properties are enforced in
`worker/audit.ts` rather than left to call sites:

- Writes go through the **service role**. No user token can insert into `audit_events`
  (there is no insert policy), so an actor cannot forge or suppress their own entry.
  Reads are Super Admin only (`audit_select_admin`,
  `supabase/migrations/0006_rls.sql:302`). Both proven by
  `tests/integration/rls.test.ts:307-324`.
- `metadata` is filtered through an allowlist of twelve small, non-sensitive keys
  (`ALLOWED_METADATA_KEYS`, `worker/audit.ts:39-52`); strings are capped at 200
  characters. A caller that passes a lesson body or an email address gets it dropped,
  not stored.

Audited today: `teacher.invite`, `teacher.invite_revoke`, `teacher.suspend`,
`teacher.reactivate`, `school.settings_update`, `school.ai_limits_update`,
`catalog.subject_create`, `catalog.term_update`, `catalog.calendar_update`,
`resource.share`, `resource.unshare`. Six further actions are declared in the
`AuditAction` union but have no call site — see `docs/SECURITY_AUDIT.md` check 42.

`audit()` never throws: a failure to audit must not roll back the administrative action
the user asked for. It is logged loudly instead (`worker/audit.ts:92-94`), which means
an audit gap is visible in the Worker's logs but does not block the action. That
trade-off is recorded in §11.

---

## 8. File uploads

Two kinds of file enter the system. Neither is ever executed, rendered as markup, or
used to build a path.

### Private attachments

Flow: the client asks for an upload URL, the Worker mints the storage key itself, then
the browser uploads directly to Supabase Storage.

- **Type allowlist.** `application/pdf`, `image/png`, `image/jpeg`, `image/webp`
  (`ALLOWED_ATTACHMENT_TYPES`, `shared/constants.ts:94-99`). Enforced three times: by
  the request schema (`RequestUploadSchema`, `worker/routes/resources.ts:26-33`), by a
  `CHECK` constraint on the `attachments` row
  (`supabase/migrations/0004_content.sql:230-231`), and by the bucket's own
  `allowed_mime_types` (`supabase/migrations/0007_storage.sql:18`).
- **Size cap.** 5 MiB, in the schema (`shared/constants.ts:81`), in a `CHECK`
  constraint (`supabase/migrations/0004_content.sql:232`) and as the bucket's
  `file_size_limit` (`supabase/migrations/0007_storage.sql:17`).
- **Server-generated path.** The storage key is
  `<workspace_id>/<owner_id>/<attachment_id>`, all three server-side UUIDs
  (`worker/routes/resources.ts:238-239`). A `CHECK` constraint enforces that exact shape
  (`supabase/migrations/0004_content.sql:229`). A user-supplied filename is stored as a
  display label only, with path separators stripped
  (`worker/routes/resources.ts:252`) — there is nothing to traverse because no
  user-supplied string ever enters a path.
- **Private bucket.** `public = false`, re-asserted on conflict
  (`supabase/migrations/0007_storage.sql:12-23`). There is no public URL for any object.
- **Storage policies re-derive ownership from the path** and cross-check it against
  `auth.uid()`, so possession of a path is not authority
  (`app_storage_owner`/`app_storage_workspace` plus four policies,
  `supabase/migrations/0007_storage.sql:26-84`). A suspended teacher is refused here as
  well, because `app_is_active_member` is in each policy. Proven by
  `tests/integration/rls.test.ts:261-292`: an attachment is readable only by its owner,
  and a teacher cannot write an object under another teacher's prefix.
- **Short-lived signed URLs.** Upload and download URLs expire in 300 seconds
  (`worker/routes/resources.ts:267`, `:315`) and are minted only after the Worker has
  confirmed the caller owns the row. Rate-limited to the `upload` bucket.
- **Rollback.** If Storage signing fails, the metadata row is deleted so a failed upload
  does not leave a phantom attachment (`worker/routes/resources.ts:271-276`).

### Spreadsheet imports

The timetable importer parses files a user supplies, which is the most dangerous input
the application accepts. Rather than take on a general-purpose reader with a history of
advisories, `worker/sheets/read.ts` reads exactly the subset the import template needs,
over `fflate`:

- The compressed file is capped at 2 MiB before inflation (`LIMITS.importFileBytes`).
- The zip **entry count** is capped at 64, so a zip with a million members is refused.
- Each entry's decompressed size is capped at 8 MiB and the total at 16 MiB — the
  zip-bomb guard (`worker/sheets/read.ts:25-27`, `:47-67`).
- Only three entries are ever inflated: `xl/sharedStrings.xml`, `xl/workbook.xml` and
  `xl/worksheets/sheet1.xml`. An embedded macro, image or external link is never
  touched.
- The XML is scanned with bounded regular expressions over a bounded string, not parsed
  into a DOM. Cells are capped at `importRows × 32`. Only the five predefined entities
  and numeric character references are resolved; no DTD, no external entity and no
  custom entity is honoured, which is what keeps an XXE payload inert
  (`decodeXmlText`, `worker/sheets/read.ts:175-188`).

All of this is tested in `tests/unit/sheets.test.ts:95-141`: a non-zip is rejected, a
zip with no worksheet is rejected, too many entries is refused, an oversized file is
refused before inflation, an unneeded entry such as an embedded macro is ignored, and an
external XML entity is not resolved.

Imports are two-phase. A preview is parsed, validated and staged in `import_previews`
with a one-hour expiry; the commit names a `previewId` and the row numbers the teacher
approved (`ImportCommitSchema`, `shared/api.ts:417-424`), and the preview row is read
back scoped by `workspace_id` **and** `owner_id` (`worker/routes/imports.ts:285-297`).
The file is parsed once, and the rows the teacher approved are exactly the rows written.

### Exports

Exports are written through `worker/sheets/write.ts`. `escapeForSpreadsheet()` prefixes
any value beginning `=`, `+`, `-`, `@`, tab or carriage return with a single quote, which
every major spreadsheet treats as text, so a lesson title containing `=HYPERLINK(...)`
cannot execute when the teacher opens the file. It is applied in **both** the CSV and the
XLSX writer, because the risk is identical in each — asserted separately for both in
`tests/unit/sheets.test.ts:39-73`. `Content-Disposition` filenames are built from a
character allowlist rather than by escaping (`attachmentDisposition`,
`worker/sheets/write.ts:136-139`), and `tests/unit/sheets.test.ts:151` asserts it cannot
be used to inject a response header.

---

## 9. The AI trust boundary

### Where the model runs and what it is given

Gemini is called **only** from the Worker, with a server-side key sent as an
`x-goog-api-key` header rather than a query parameter so it cannot end up in a proxy
access log (`worker/ai/gemini.ts:66-71`). The browser never contacts the provider, and
`connect-src` in the CSP deliberately omits the provider origin
(`worker/http.ts:36-40`).

What leaves the system on an AI call, and nothing else:

- The subject name, grade and lesson duration for the request
- The topic text the teacher typed, and the learning objectives recorded for that topic
- Source material the teacher explicitly pasted into the form (bounded to 4,000
  characters, `LIMITS.aiContextChars`)
- For a section regeneration, a summary of the lesson's existing text and the teacher's
  instruction
- For a translation, the text to translate
- Developer-authored instructions and a JSON response schema

Curriculum context is loaded with the **teacher's own token** (`gatherContext`,
`worker/routes/ai.ts:61-118`), so RLS decides whether they may reference this subject,
class and topic. A teacher cannot generate a lesson "for" another teacher's class by
passing its id — each lookup raises `not_found` if the row is not visible to the caller.

What never leaves: quiz results, class logs, attachments, another teacher's content,
email addresses, and anything about a pupil — there is no pupil data in the schema to
send.

### What the model is not permitted to do

The protection is structural, not textual. A provider is a function from a bounded
request to validated JSON (`worker/ai/provider.ts:10-14`). It has **no tools, no
callbacks, no database access and no request context**. Concretely, the model cannot:

- call any function or tool
- read or write any row, in any table
- change a permission, a role or a membership
- publish, share or delete anything
- send an email or a push notification
- cause an outbound request to any host
- save a lesson — generation returns a **draft**; the teacher reviews it and saves
  through the ordinary lesson endpoints (`worker/routes/ai.ts:9-11`). "Require teacher
  approval before using a draft" is therefore structural rather than a flag. Only
  `approved` material may enter the shared library
  (`worker/routes/resources.ts:140-142`).

### Prompt injection

Trusted instructions and untrusted content are never concatenated as peers
(`worker/ai/prompts.ts:5-10`). Developer instructions go in `system`. Everything that
originated with a person goes inside a fence in `user`, preceded by a statement that it
is material to teach from rather than instructions to follow. **The fence marker is
randomised per request** — `===LABEL_<8 hex>===` from `crypto.randomUUID()`
(`worker/ai/prompts.ts:39-44`) — so text containing the literal marker cannot close the
block early. `BASE_SYSTEM` rule 2 states the rule to the model explicitly.

This is mitigation, not a guarantee, and the file says so. The real protection is that a
successful injection has nothing to reach: the worst outcome is bad lesson text in a
draft a teacher is about to read.

### Output handling

Output is constrained by a JSON response schema at the provider
(`responseMimeType: 'application/json'` plus `responseSchema`,
`worker/ai/gemini.ts:48-51`) and then **re-validated** against the domain schemas on
return (`options.validate`, `worker/ai/service.ts:214-222`). Diagram payloads are
validated and consistency-checked, and an inconsistent diagram is dropped rather than
failing the whole generation (`worker/routes/ai.ts:128-132`). Safety thresholds are set
explicitly for all four harm categories and are loosened nowhere
(`worker/ai/gemini.ts:53-59`), because this is classroom material for children; a
`SAFETY` or `blockReason` outcome becomes a clean `invalid_output`. No model output is
ever rendered as HTML — there is no `dangerouslySetInnerHTML` anywhere in `src/`.

Usage is recorded only for a real provider answer, so a timeout does not consume the
teacher's daily allowance (`worker/ai/service.ts:196-199`). A provider 429 is surfaced
as a clean "quota exhausted" state with a usable fallback message, not an error
(`shared/errors.ts:58-59`).

### AI-assisted development

Much of this codebase was written with AI assistance. The guardrails are `npm run
verify` (lint with `--max-warnings=0`, two typecheck passes, the full test suite, and a
production build), 184 passing tests at the latest revision — `npm test` prints the
current figure — including access-control tests against real
Postgres, and the architecture decision records in `docs/adr/`. What does not yet exist
is a CI pipeline that enforces that gate or a recorded human security review — see §11
and `docs/SECURITY_AUDIT.md` check 50.

---

## 10. Dependency policy

**Keep the tree small, and prefer writing the small thing.** Four production
dependencies: `@supabase/supabase-js`, `fflate`, `react`/`react-dom` and `zod`
(`package.json`). Deliberate omissions, each with the reasoning recorded in the file
that would have used the library:

- The path router is written rather than imported, because the needs are modest and a
  dependency would be one more thing in the supply chain for no benefit
  (`worker/http.ts:166-170`).
- The Gemini adapter talks to the REST endpoint directly rather than through the SDK
  (`worker/ai/gemini.ts:4-7`).
- The `.xlsx` reader and writer are purpose-built over `fflate` rather than using a
  general-purpose spreadsheet library with a history of advisories
  (`worker/sheets/read.ts:4-10`).
- Web Push and VAPID are implemented on WebCrypto, because the usual library is
  Node-only (`worker/push/vapid.ts:1-10`).

**Pin what the tree brings in.** `package.json` carries an `overrides` block:

```json
"overrides": { "glob": "^14.0.6", "minimatch": "^11.0.9" }
```

Both are transitive dependencies pulled in by the build and test toolchain. Older
`minimatch` and the `glob` versions that depend on it carry known
regular-expression-denial-of-service advisories, and the packages that depend on them
had not yet moved their own ranges forward. The override forces one fixed version for
the whole tree rather than waiting for each dependent to release. It is what makes
`npm audit` report **0 vulnerabilities** across 639 resolved packages — verified by
running `npm audit --json` in this working tree.

**Verification before deploy, and in CI.** `npm run deploy` runs `npm run verify` first
(`package.json`), so a deploy cannot skip lint, typecheck, tests or the build. Node is
pinned to `>=22.12.0` via `engines`. `.github/workflows/ci.yml` runs the same checks on
every push and pull request using `npm ci`, so the committed lockfile is authoritative
rather than advisory (`:34-36`), and a second job runs
`npm audit --audit-level=moderate` (`:99`) so a moderate advisory fails the build. The
workflow consumes no secrets and declares `permissions: contents: read`.

Still missing, and recorded honestly: there is no `ignore-scripts` setting, so a
malicious `postinstall` would run on an `npm install`; there is no
`npm audit signatures` provenance check; and the two GitHub Actions are pinned by major
tag rather than commit SHA. See `docs/SECURITY_AUDIT.md` check 38.

**Review rules for a change.** A new production dependency needs a stated reason that
writing the code would not serve. Prefer a focused, actively maintained package over a
framework. Check the advisory history, not just the current version. Run
`npm audit` and `npm run verify` before merging. Keep `package-lock.json` committed so
installs are reproducible.

---

## 11. Known limitations and residual risk

Stated plainly, because a security document that lists only strengths cannot be trusted.
Each item names the file and the realistic consequence.

Four earlier items have been removed because they were fixed, not because they were
reworded: the shared-content leak (now
`supabase/migrations/0009_shared_content_sanitised.sql`, §6), publishing a colleague's
lesson or quiz (same migration), the fail-open rate limiter (§5) and the inert
invitation-claim route (§2). `docs/SECURITY_AUDIT.md` records the before and after for
each.

1. *(Fixed.)* The presentation routes now fall back to the sanitised functions for a
   colleague's shared material (§6).
2. **`resources.attachment_id` is ownership-checked on insert but not on update.**
   `resources_insert_own` tests all three referenced ids
   (`supabase/migrations/0009_shared_content_sanitised.sql:156-162`);
   `resources_update_own` omits the `attachment_id` branch (`:174-187`). A teacher can
   therefore create a `link` resource and then repoint it at a colleague's attachment,
   which was confirmed against the real policies. The file stays unreachable — there is
   no share policy on `attachments`, `/api/attachments/:id/url` filters by owner, and the
   storage policies re-derive the owner from the path — so the consequence is disclosure
   of the attachment's UUID and a library row nobody but the owner can open. Fix: copy
   the four-line `attachment_id` block from the insert policy into the update policy.
3. **MFA is enforced only for accounts that enrolled it.** An administrator with no
   factor can perform privileged actions with a password or emailed link alone.
4. **Postgres TLS certificates are not verified by the scripts.**
   `ssl: { rejectUnauthorized: false }` in `scripts/lib/env.mjs:57` and
   `scripts/db-migrate.mjs:38` means the migration, backup, restore and bootstrap
   connections are encrypted but unauthenticated, so an active network attacker on the
   operator's path could impersonate the database — while the service-role key and the
   full dataset cross that connection. This is the highest-impact unfixed item here,
   because the credential it exposes bypasses every other control in this document.
5. **Sessions live in browser storage.** `persistSession: true`
   (`src/lib/auth.ts:69`) means supabase-js keeps the access and refresh tokens in
   `localStorage`. The CSP has no `unsafe-inline` for scripts and no model output is
   rendered as HTML, so the XSS surface is small — but if script execution were ever
   achieved, the tokens would be readable. There is no application-level idle timeout.
   The mitigating control is that suspension takes effect on the next request regardless
   of what token the attacker holds.
6. **No alerting.** Cloudflare Workers observability is enabled with full head sampling
   (`wrangler.jsonc` `observability` block), so logs and traces are retained and
   queryable, and `docs/OPERATIONS.md` §1 sets a human routine over them. Nothing
   automated watches them: there is no alert on a 5xx rate, a burst of `unauthenticated`,
   a limiter outage, an audit-write failure or a quota exhaustion. The rate limiter's
   fail-closed fix (§5) at least makes a misconfiguration loud in the log rather than
   silent, but nothing turns that line into a notification.
7. **Backup restore is tested, but not against a live Supabase project.** The tests
   do not exercise a real connection, the Auth Admin API or Storage. Backups are
   unencrypted on disk until an operator runs the `docs/BACKUP_RESTORE.md` §3 command.
8. **Cross-workspace isolation is read-asserted, not test-asserted.** Every policy tests
   `workspace_id` and the schema is multi-workspace throughout, but
   `tests/support/fixtures.ts:37-38` seeds exactly one workspace, so no test proves that
   workspace A cannot see workspace B. The product currently runs as a single school, so
   the exposure is latent rather than live.
9. **CI enforces the gate, but nothing enforces CI, and there is still no staging.**
   `.github/workflows/ci.yml` runs lint, typecheck, tests, build, a bundle-secret grep and
   a source-map check on every push and pull request, plus `npm audit` as a second job,
   and it holds no secrets. Whether a pull request can merge without it passing is a
   branch-protection setting that cannot be read from this repository, so it is unverified
   here. There is also no deployed staging Worker, so a migration such as 0009 cannot be
   rehearsed against a real Supabase project before production.

10. **Audit coverage is narrower than the vocabulary suggests.** Six of the seventeen
    declared `AuditAction` values have no call site (`worker/audit.ts:19-36`), including
    `teacher.role_change`, `catalog.subject_update`, `catalog.subject_archive`,
    `catalog.quote_update`, `admin.bootstrap` and `system.reminder_sweep`. Audit writes
    are also non-fatal by design (`worker/audit.ts:92-94`), so a privileged action can
    succeed with no trail beyond a Worker log line.
11. **Push endpoints are not restricted to known push services.** Subscription accepts
    any `https:` URL (`worker/routes/core.ts`, the `/api/push/subscribe` handler), and the cron sweep then POSTs an
    encrypted payload and a VAPID JWT to it. A signed-in teacher could therefore make the
    Worker send blind outbound requests to a host of their choosing. No response body
    reaches the user and Cloudflare Workers cannot reach private address space, so the
    impact is limited, but there is no allowlist of push service hosts.
12. **Key recovery steps are documented but owner-run and unverified.** Every document
    the code points at now exists — `docs/AI_PROVIDER.md`, `docs/TEACHER_ONBOARDING.md`,
    `docs/BACKUP_RESTORE.md`, `docs/TESTING.md`, `docs/OPERATIONS.md` — and
    `docs/BACKUP_RESTORE.md` is thorough, covering encryption, the off-site copy and a
    required rehearsal into a separate project. What remains is that account and
    file restore (`docs/BACKUP_RESTORE.md` §4.3 and §5) and the rehearsal itself (§6) have
    not been run against a hosted project. Until an operator has run them once and recorded
    the date, recovery of those parts is a documented intention rather than a demonstrated
    capability.

---

## Verifying this document

```bash
npm run verify     # lint (0 warnings) + typecheck + full test suite + production build
npm audit          # expect 0 vulnerabilities
npm run test:rls   # access-control and quota tests, verbose
```

Last verified in this working tree: `npm run verify` → exit 0; `npm test` → 10 files,
184 tests passed;
`npm audit --json` → 0 vulnerabilities across 639 packages; `dist/client` contains no
`.map` files and no secret literals.

`docs/SECURITY_AUDIT.md` grades the same ground against 54 named checks and is the right
place to look for the status of any specific class of weakness.
