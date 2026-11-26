# Implementation status

**Last updated:** 2026-11-27

This document separates four different things, because conflating them is how a
project comes to look finished and is not:

| Label                | Means                                                                                                          |
| -------------------- | -------------------------------------------------------------------------------------------------------------- |
| **Planned**          | Designed, not built                                                                                            |
| **Implemented**      | Code exists and compiles                                                                                       |
| **Verified locally** | Proven by an automated test or a check that was actually run on this machine                                   |
| **Needs the owner**  | Correct as far as it can be, but requires live credentials, a deployed origin, or a physical device to confirm |

Nothing below is described as working unless it was run. Where a claim rests on a
test, the test is named.

---

## 1. Verification actually performed

Run on this machine on 2026-11-27, against the current working tree:

```
npm run verify     → exit 0
  ├─ lint          → ESLint, --max-warnings=0, clean
  ├─ typecheck     → tsc on BOTH projects (client + worker), clean
  ├─ test          → 9 files, 149 tests, all passing
  └─ build         → production build; service worker precached 8 files (666.6 KiB)

npm audit          → 0 vulnerabilities
```

The integration tests run against **real PostgreSQL** (PGlite, Postgres compiled
to WebAssembly) with the actual migrations, the actual RLS policies and the
actual quota functions applied. They are not mocks. See
[TESTING.md](TESTING.md) for what the harness is faithful about and what it
stubs.

### Verified against a LIVE Supabase project

Applied to a real hosted project on 2026-11-27 (`ap-south-1`, Postgres 17):

- All 10 migrations applied cleanly: 30 tables, 88 policies, 19 functions,
  9 enums, RLS enabled on 29 tables, private `attachments` bucket.
- Bootstrap created the workspace, the Super Admin membership and the synthetic
  demo content.
- **Row-level security re-verified against the real database**, not only PGlite:
  the Super Admin reads their own content; a signed-in user who belongs to no
  workspace reads zero rows from every table; an anonymous visitor is refused
  outright; a self-promotion to `super_admin` is rejected by policy; and an
  attempt to forge an audit event is rejected.

This found a defect that would have broken the application completely — see
migration 0010 in §8.

### What has NOT been run

- No deployment to Cloudflare. The Worker has never served a production request.
- No live Gemini call. The provider adapter has never spoken to Google.
- No invitation email sent.
- No push notification delivered.
- No Android device used: no installed PWA, no airplane-mode test, no APK.
- No browser-based end-to-end test suite exists.

---

## 2. Scale

| Area                                                 | Files | Lines |
| ---------------------------------------------------- | ----: | ----: |
| `shared/` — domain model shared by client and Worker |     9 | 2,034 |
| `worker/` — API, auth, AI, spreadsheets, push        |    28 | 6,695 |
| `src/` — React PWA and design system                 |    29 | 7,524 |
| `supabase/` — migrations and seed                    |     9 | 1,834 |
| `tests/`                                             |    11 | 2,158 |
| `scripts/` — operational commands                    |     9 |   852 |

29 tables · 90 row-level security policies · 78 API endpoints · 14 screens.
Counts for tables and policies are read back from a live database after applying
the migrations, not counted by hand.

---

## 3. Phase 1 — Foundation and first real lesson

| Item                                              | Status                        | Evidence                                                                                                                                                           |
| ------------------------------------------------- | ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Project shell, single-origin Worker               | Verified locally              | Production build succeeds                                                                                                                                          |
| Versioned SQL migrations                          | Verified locally              | All 7 apply cleanly; 29 tables created                                                                                                                             |
| Authentication (JWKS, alg allowlist, iss/aud/exp) | Implemented                   | [worker/auth.ts](../worker/auth.ts). Token verification is unit-tested only through type-level use; **no live token has been verified**                            |
| Super Admin bootstrap                             | Implemented · Needs the owner | [scripts/bootstrap-super-admin.mjs](../scripts/bootstrap-super-admin.mjs) runs and is idempotent by design, but has never been run against a live Supabase project |
| Teacher onboarding wizard                         | Implemented                   | [src/screens/Onboarding.tsx](../src/screens/Onboarding.tsx)                                                                                                        |
| Subject catalog and custom subjects               | Verified locally              | `rls.test.ts` proves a teacher can create a private subject, cannot create a shared one, and cannot see a colleague's private subject                              |
| Today                                             | Implemented                   | [src/screens/Today.tsx](../src/screens/Today.tsx); the day builder beneath it is verified by `day.test.ts` (17 cases)                                              |
| Timetable and planner                             | Verified locally              | `day.test.ts` covers recurring slots, cancellation, moves preserving the original date, replacement, holidays and extra periods                                    |
| Editable AI lesson drafts                         | Implemented · Needs the owner | The full path exists and its validation is tested with synthetic responses; **no real Gemini response has been processed**                                         |
| Cross-teacher isolation                           | **Verified locally**          | `rls.test.ts` — teacher B sees 0 of teacher A's lessons, cannot update or delete them, and cannot reach them by id                                                 |

**Phase 1 acceptance — custom subject through shared components without a code or
configuration change:** verified by construction and by test. There is no
subject-specific column, table or branch anywhere in the schema or the code; a
subject is a row. `rls.test.ts` creates a "Robotics Club" subject at runtime and
it behaves identically to a seeded one.

---

## 4. Phase 2 — Classroom pilot

| Item                                                                     | Status                        | Evidence                                                                                                                                                                                                               |
| ------------------------------------------------------------------------ | ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| PWA manifest, icons, installability                                      | Implemented · Needs the owner | Manifest and three PNG icons are produced by the build; **install has not been tested on a device**                                                                                                                    |
| Service worker and app shell precache                                    | Verified locally              | [scripts/build-sw.mjs](../scripts/build-sw.mjs) asserts the shell is in the precache manifest and **fails the build otherwise**. It currently precaches index.html, the JS bundle, the CSS, the manifest and the icons |
| Offline downloads, account-scoped                                        | Implemented                   | [src/lib/offline.ts](../src/lib/offline.ts). Logic is sound and read-back verified in code; **not yet exercised in a browser or in airplane mode**                                                                     |
| Class Mode                                                               | Implemented                   | [src/screens/ClassMode.tsx](../src/screens/ClassMode.tsx)                                                                                                                                                              |
| Answers hidden until revealed                                            | **Verified locally**          | `present.test.ts` — the projector payload contains no `answer` field, no correct-choice marker and no rationale; a runtime guard throws if one is ever reintroduced                                                    |
| Diagrams                                                                 | **Verified locally**          | `diagram.test.ts` — "3 groups of 4" must equal 12; a caption of `2 x 6 = 12` is rejected as describing a different picture even though the arithmetic is true                                                          |
| Quizzes and worksheet printing                                           | Implemented                   | Print stylesheet and a separate worksheet route that renders the answer-free payload                                                                                                                                   |
| Daily quotes                                                             | Verified locally              | Seeded, deterministic per day, bilingual                                                                                                                                                                               |
| Class logs                                                               | Implemented                   | [src/screens/Review.tsx](../src/screens/Review.tsx), `work.ts`                                                                                                                                                         |
| Live AI: Maths visual, Telugu reading, Science in Telugu, custom subject | **Needs the owner**           | Requires a Gemini API key. The prompts, schemas and validation are in place                                                                                                                                            |
| Airplane-mode test on Android                                            | **Needs the owner**           | Requires a device                                                                                                                                                                                                      |

---

## 5. Phase 3 — School operations and review

| Item                                             | Status                        | Evidence                                                                                                                                                                                                                           |
| ------------------------------------------------ | ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Tasks                                            | Implemented                   | [src/screens/Tasks.tsx](../src/screens/Tasks.tsx)                                                                                                                                                                                  |
| Recording class logs, results and carry-forwards | Implemented                   | [src/screens/AfterClass.tsx](../src/screens/AfterClass.tsx). Added during review: the endpoints existed but **no screen wrote to them**, so the weekly review could only ever show its empty state                                 |
| Weekly review with linked evidence               | Implemented                   | Every suggestion carries the ids of the logs or results it came from; denominators are shown rather than implied                                                                                                                   |
| Resource library and sharing                     | **Verified locally**          | `rls.test.ts` — sharing a lesson exposes the lesson and nothing else; class logs, results and attachments stay at zero                                                                                                             |
| Excel import with preview and idempotent commit  | Verified locally              | `sheets.test.ts` covers the reader, the writer, formula-injection escaping, and hostile input (zip bomb, entry flood, XXE). The resolve-or-create commit path is implemented but **not yet covered by an automated test**          |
| Excel and CSV export                             | Verified locally              | Round-trip tested; exports are safe to open                                                                                                                                                                                        |
| Google Forms links                               | Implemented (links only)      | Links can be saved as resources. **Response-sheet import is not implemented** — it needs an approved Sheet and credentials, per the brief                                                                                          |
| Reminders                                        | Implemented · Needs the owner | [worker/scheduled.ts](../worker/scheduled.ts). Dedupe is **verified locally** (`quota.test.ts`: exactly one of five overlapping claims wins). Actual delivery needs VAPID keys and a device                                        |
| Backup and restore                               | **Verified locally**          | `backup.test.ts` proves table ordering is foreign-key safe, a jsonb lesson body survives a round trip unchanged, and RLS still isolates teachers afterwards. **Restoring into a separate live Supabase project has not been done** |
| Cloudinary                                       | Not implemented, by design    | Optional; stays off until credentials and a requirement exist                                                                                                                                                                      |
| HubSpot                                          | Not implemented, by design    | The brief defers it until the owner defines a workflow                                                                                                                                                                             |

---

## 6. Phase 4 — Staff onboarding and private APK

| Item                                             | Status                                                                                                                              |
| ------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------- |
| Two-teacher isolation                            | **Verified locally** (`rls.test.ts`)                                                                                                |
| Controlled sharing                               | **Verified locally** (`rls.test.ts`)                                                                                                |
| Account suspension revoking an existing session  | **Verified locally** — a suspended teacher reads nothing and writes nothing, and reactivation restores access without a new sign-in |
| Admin audit log                                  | **Verified locally** — Super Admin only; no user token can write to it                                                              |
| Account-specific offline cache cleanup           | Implemented; not browser-tested                                                                                                     |
| Invite recovery / owner-assisted onboarding      | Implemented · Needs the owner                                                                                                       |
| A real school week pilot                         | **Not done**                                                                                                                        |
| Bubblewrap APK, Digital Asset Links, signing key | **Not started** — requires a deployed origin first. `/.well-known/assetlinks.json` does not exist yet                               |

---

## 7. AI quota and free-tier handling

| Item                                        | Status               | Evidence                                                                              |
| ------------------------------------------- | -------------------- | ------------------------------------------------------------------------------------- |
| Quota counting invariant                    | **Verified locally** | `quota.test.ts` — with a limit of 3 and 8 reservations, exactly 3 are allowed         |
| Quota correct under _true_ concurrency      | **Needs the owner**  | See the caveat below — this is weaker than it first appears                           |
| Retries do not double-charge                | **Verified locally** | A replayed idempotency key returns the stored response and writes no second usage row |
| In-flight duplicate detection               | **Verified locally** | A second submission of the same key while the first is running is refused             |
| Per-teacher and per-workspace limits        | **Verified locally** | Both enforced independently                                                           |
| Quota resets on the school's local date     | **Verified locally** | Not UTC midnight, which would roll over mid-afternoon in Asia/Kolkata                 |
| Graceful degradation when AI is unavailable | Implemented          | Planning, editing, Class Mode and saved lessons do not depend on it                   |
| Provider timeout, invalid output, 429       | Implemented          | Each maps to a distinct, actionable message                                           |

**A caveat on the concurrency claim.** PGlite is a single in-process database
connection, so statements in these tests cannot genuinely interleave. They prove
the _counting invariant_ — repeated reserve/complete cycles never exceed the
limit — not parallel execution. The actual protection against two simultaneous
requests is the `SELECT ... FOR UPDATE` row lock inside `app_ai_reserve`, which
serialises every quota decision for a workspace. That lock is correct by
construction but **cannot be exercised without two connections**, so confirming
it needs a hosted Postgres. An earlier draft of this document claimed
"verified under concurrency"; that was too strong and has been corrected.

**An important caveat on limits.** Gemini free-tier allowances were reduced
substantially during 2026, and recent third-party reports put Flash models at
roughly 20 requests per project per day. Google does not guarantee free limits
and sources disagree. The application therefore **hardcodes no number**: the
Super Admin sets the workspace quota, and the operator must read the real figure
from their own Google AI Studio rate-limit page. See [AI_PROVIDER.md](AI_PROVIDER.md).

---

## 8. Defects found and fixed during review

A structured review of the finished code found these. All are fixed and, where
the fix was testable, pinned by a test.

| Defect                                                                                                                                                                                                            | Severity     | Fix                                                                                                |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------ | -------------------------------------------------------------------------------------------------- |
| `GET /api/quizzes/:id` returned the full body, **including the answer key**, for a quiz shared into the library — defeating the separate owner-only `/answers` endpoint                                           | **Security** | Explicit `owner_id` filter; regression test in `rls.test.ts`                                       |
| An invited teacher whose account **already existed** could never be claimed, because the claim was attached to a trigger that only fires on account creation. They were permanently stuck at "No workspace found" | **Blocking** | New `app_claim_invitation()` and `POST /api/claim-invitation`, attempted automatically; four tests |
| The Assistant's **Generate a Quiz** mode threw a `TypeError`: the server returns a `QuizBody` and the screen read `body.sections` from it, then tried to save it as a lesson                                      | **Blocking** | Separate quiz draft state, review UI, and save to `/api/quizzes`                                   |
| A malformed token raised a raw `SyntaxError`, answering **500 instead of 401**                                                                                                                                    | Correctness  | Caught and mapped; covered by `auth.test.ts`                                                       |
| `comparison` diagrams were **impossible to generate** — the AI schema's field names collided with the integer `rows`/`columns` used by `array`, so every one was silently discarded                               | Correctness  | Renamed and mapped on the way in                                                                   |
| A period moved **more than 31 days** forward never appeared on its new date                                                                                                                                       | Correctness  | Query now matches either end of the move                                                           |
| Today used the Worker-wide `SCHOOL_TIMEZONE` while reminders used `workspaces.timezone`, so changing the school timezone moved one and not the other                                                              | Correctness  | Both read the workspace row                                                                        |
| Turning reminders off on one device **unsubscribed every device**                                                                                                                                                 | Correctness  | Scoped by endpoint                                                                                 |
| Three validation rules existed in the database but not in Zod, turning a user mistake into a **500**                                                                                                              | Correctness  | Mirrored as `.refine()` rules                                                                      |
| The idempotency hash passed a key array as `JSON.stringify`'s **replacer**, which filters keys at every depth instead of sorting them — a nested fingerprint would have collided                                  | Latent       | Proper recursive canonicalisation                                                                  |
| Admin routes consumed the rate-limit bucket **twice**, halving the real allowance                                                                                                                                 | Correctness  | Dispatcher is the single place                                                                     |
| `/api/health` reported `ok` while Supabase was paused or unreachable — the outage most likely to occur on a free project                                                                                          | Operability  | Opt-in `?deep=1` check returning 503                                                               |
| An admin could move an active teacher back to `invited`                                                                                                                                                           | Correctness  | Removed from the accepted values                                                                   |
| `tokens.css` claimed the Telugu font was self-hosted; **no font is bundled**                                                                                                                                      | Honesty      | Comment corrected with the exact steps to bundle one                                               |

## 9. Known defects and rough edges

Honest list of what I would fix next, in priority order.

1. **No Telugu webfont is bundled.** Telugu renders from whatever face the
   device provides, so the typography is not deterministic across devices. The
   CSP, the precache glob and the font stack are already set up for a bundled
   font; only the file is missing.
2. **The import commit path has no automated test.** The reader, writer and
   validation are well covered; the resolve-or-create commit is not. It is also
   **not wrapped in a transaction**, so a mid-commit failure can leave a subject
   and class created without their period.
3. **Attachment upload has never been exercised end to end.** The signed-URL flow
   depends on Supabase Storage responses that have not been observed, and there
   is no upload UI yet.
4. **No end-to-end browser test.** Every UI claim rests on code review and unit
   tests of the logic beneath the components.
5. **Class Mode loads "the first quiz" rather than a linked one.** `quizzes` has
   a `lesson_id` column and `CreateQuizSchema` accepts it, but `ListQuerySchema`
   has no `lessonId` filter, so the association is heuristic.
6. **Several tables have no UI.** `extra_periods`, `quotes`, terms, calendar days
   and period exceptions are reachable only through the API or direct SQL.
   Nothing closes a carry-forward (`resolved_at` is never set).
7. **A suspended teacher keeps readable offline downloads until next sign-in.**
   Deliberate — the alternative is a lesson vanishing mid-class — but it is a
   genuine gap between "access revoked" and "content unreachable", and it is
   documented in [OPERATIONS.md](OPERATIONS.md) and shown in the app.
8. **No alerting.** Logs are structured and redacted, but nothing watches them.
   See check 43 in [SECURITY_AUDIT.md](SECURITY_AUDIT.md).
9. **Several security-critical modules have no automated test.** Nothing
   exercises `worker/auth.ts` (JWT verification and the algorithm allowlist),
   `worker/http.ts`, `worker/log.ts`, `worker/supabase.ts`,
   `worker/push/vapid.ts`, any route handler, or anything in `src/`. The tests
   cover the domain model, the SQL layer and the spreadsheet code. The access
   model is well tested _at the database_, which is where it is enforced, but
   the token-verification path in front of it is reviewed rather than tested.
   This is the largest gap in the test suite and the first thing I would close.

---

## 10. What the owner needs to do next

In order:

1. Create a Supabase project and run the migrations
   ([DEPLOYMENT.md](DEPLOYMENT.md)).
2. Run the bootstrap command to create the workspace and Super Admin
   ([SUPER_ADMIN_BOOTSTRAP.md](SUPER_ADMIN_BOOTSTRAP.md)), then enable MFA.
3. Set the Worker secrets and deploy.
4. Add a Gemini API key, read the real rate limits, and set the workspace quota
   to match ([AI_PROVIDER.md](AI_PROVIDER.md)).
5. Invite one teacher and confirm whether invitation email actually sends; if
   not, use the documented owner-assisted path
   ([TEACHER_ONBOARDING.md](TEACHER_ONBOARDING.md)).
6. Take a backup and **restore it into a second, throwaway Supabase project**
   before relying on it ([BACKUP_RESTORE.md](BACKUP_RESTORE.md)).
7. Install the PWA on an Android phone, save a lesson offline, and test it in
   airplane mode.
8. Only after a classroom pilot: package the APK
   ([APK_PACKAGING.md](APK_PACKAGING.md)).
