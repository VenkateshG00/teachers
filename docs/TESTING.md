# Testing

How LessonWell is tested, what the suites actually prove, and — in equal detail — what
they do not. Figures in this document describe the current working tree: `npm test` runs
**9 test files and 149 tests**, and `npm run verify` (lint, typecheck, test, build) exits 0.

---

## 1. Goals, and what counts as critical

The test suite is not aiming at a coverage percentage. It is aimed at the small number of
properties where a defect is either invisible until it has already caused harm, or is
impossible to apologise for afterwards. In priority order:

1. **Access control.** One teacher must never see another teacher's lessons, class logs,
   results or attachments; a suspended account must stop working against a session issued
   before the suspension; a Super Admin must be able to administer people without reading
   private teaching material. These are database policies, so they are tested in a database.
2. **Nothing private reaching a projector.** The Class Mode payload must not contain
   teacher notes, assessment guidance, quiz answers or rationales — not hidden, _absent_.
3. **Teacher edits surviving machine writes.** Regenerating one lesson section must leave
   every other section byte for byte identical.
4. **Arithmetic and pictures agreeing.** A generated diagram that disagrees with its own
   numbers or its caption must be rejected before it can be stored and shown to a class.
5. **Quota and idempotency.** A small free daily allowance must be counted correctly, and a
   retry must not spend a second unit of it.
6. **Recoverability.** A backup must restore in an order foreign keys accept, with values
   intact and access control still working afterwards.
7. **Time.** The school runs in one IANA zone with schedule rules stored as local `HH:MM`.
   Getting the conversion wrong sends a teacher to the wrong lesson.

Everything else — layout, wording, animation, screen state — is checked by using the
application, not by automated tests. That is a deliberate position, set out in §7 and §8.

---

## 2. Test types in use

There are exactly two.

**Unit tests** ([`tests/unit/`](../tests/unit)) cover pure domain logic in
[`shared/`](../shared) and the two spreadsheet modules in
[`worker/sheets/`](../worker/sheets). These modules were written to be testable without a
runtime: no network, no database, no DOM, no clock they do not accept as an argument. Where
time matters, the instant is passed in (`resolvePeriodPhase(period, at('09:45'), TZ)`), so
nothing is faked or frozen.

**Integration tests** ([`tests/integration/`](../tests/integration)) run against a real
PostgreSQL with the real migrations applied. There is no mocking layer anywhere in the test
suite — no `vi.mock`, no stub Supabase client, no fake RLS engine.

There is no third tier. There are no browser tests, no component tests and no HTTP-level
tests of the Worker; see §8.

---

## 3. The PGlite harness

[`tests/support/db.ts`](../tests/support/db.ts) is the interesting part of this repository's
testing, and it is worth explaining why it exists in that form.

### Why a mock would have been worthless

The access-control guarantees of this application are not implemented in TypeScript. They
are implemented as row-level security policies and `security definer` helper functions in
[`supabase/migrations/0006_rls.sql`](../supabase/migrations/0006_rls.sql) and its
neighbours. A hand-written fake of RLS — a predicate in a test helper that decides which
rows a user "would" see — tests the author's belief about what the policies say. If that
belief is wrong, the mock is wrong in exactly the same way as the policy, and the test
passes. The only test of a policy that means anything is one that makes PostgreSQL evaluate
that policy.

### What the harness does

[PGlite](https://github.com/electric-sql/pglite) is PostgreSQL compiled to WebAssembly, so
it runs in Node with no server, no container and no external service. `createTestDb()`
builds a database from scratch on each call:

1. **Supabase prelude.** The parts of a Supabase project that the migrations depend on but
   do not themselves create are recreated explicitly, and kept short so it is obvious what
   is real and what is a stand-in:
   - `auth.users`, with the `id`, `email`, `raw_user_meta_data` and `created_at` columns the
     migrations and the new-user trigger reference;
   - `auth.uid()`, defined as
     `nullif(current_setting('request.jwt.claim.sub', true), '')::uuid` — the same
     definition Supabase uses, which is what makes the policies under test
     byte-identical to the deployed ones;
   - `auth.role()`, reading `request.jwt.claim.role`;
   - `storage.buckets` and `storage.objects` with the `bucket_id` and `name` columns the
     storage policies in [`0007_storage.sql`](../supabase/migrations/0007_storage.sql) match
     against;
   - the `anon`, `authenticated` and `service_role` roles, the last with `bypassrls`.
2. **The real migrations**, every `.sql` file in
   [`supabase/migrations/`](../supabase/migrations) in sorted order. A failure is rethrown
   naming the file.
3. **The real seed files**, [`supabase/seed/`](../supabase/seed). These define
   `app_seed_catalog()` and `app_seed_demo_teacher()` and insert nothing by themselves, so
   the tests arrange their fixtures with the same code the bootstrap script runs in
   production.
4. **PostgREST-style grants**, applied table by table: `select, insert, update, delete` to
   `authenticated`, `all` to `service_role`. RLS then narrows those grants to rows.
5. **A replay of the migrations' `REVOKE` statements.** Supabase grants new public tables to
   `anon` and `authenticated` at creation time, so in production a migration's `revoke` is
   what actually removes access to a protected table. Applying the grants first and then
   re-executing every `revoke ...;` found in the migration files reproduces the deployed
   privilege set without restating the list of protected tables in the harness — the
   migrations stay the single source of truth. There are twelve such statements across
   `0001_core.sql`, `0005_operations.sql` and `0006_rls.sql`, and they are what makes
   `rate_limits` unreachable with any user token.

Queries then run through one of three entry points, each of which sets the role and the JWT
claim the way PostgREST does, inside a transaction so a failure cannot leave the session
stuck in a role and silently change the next test's identity:

| Helper                | Role            | `request.jwt.claim.sub` | Use                                               |
| --------------------- | --------------- | ----------------------- | ------------------------------------------------- |
| `asUser(userId, sql)` | `authenticated` | the user's id           | a signed-in teacher or admin; RLS applies         |
| `asAnon(sql)`         | `anon`          | empty                   | a signed-out visitor                              |
| `asService(sql)`      | `service_role`  | empty                   | fixture arrangement and admin paths; RLS bypassed |

`isPermissionDenied(error)` distinguishes a refusal by RLS or by a grant (`permission
denied`, `violates row-level security`, `new row violates`) from any other failure, so a
test asserting a refusal cannot be satisfied by a typo in the SQL.

### What is faithful, and what is a stand-in

Faithful: the schema, the constraints, the triggers, the `security definer` functions, every
RLS policy, the privilege set after revocation, the role switch, and the claim that
`auth.uid()` reads.

A stand-in: the two Supabase-managed tables and the two `auth` functions listed above. They
are recreated to the shapes the policies use, not to Supabase's full definitions.

### The one thing it cannot prove

The harness assumes the token Supabase issues carries `sub` as the user's id and that
PostgREST sets `request.jwt.claim.sub` from it. If GoTrue issued a different claim shape,
every policy here would still pass its test and still fail in production. **That assumption
is only testable against the live stack**, and it is the first item in §6. Everything
downstream of the claim is proven; the claim itself is not.

### Cost

Each integration file builds its own database in `beforeAll`, which is why
[`vitest.config.ts`](../vitest.config.ts) raises `hookTimeout` to 60 s and `testTimeout` to
30 s. The whole suite still finishes in a few seconds on a laptop.

---

## 4. Tools, versions and layout

| Tool                       | Version (from [`package.json`](../package.json)) | Role                                  |
| -------------------------- | ------------------------------------------------ | ------------------------------------- |
| Vitest                     | `^5.1.2`                                         | runner, for both tiers                |
| `@electric-sql/pglite`     | `^0.6.0`                                         | PostgreSQL in WebAssembly             |
| TypeScript                 | `^5.9.3`                                         | `npm run typecheck`, both projects    |
| ESLint + typescript-eslint | `^10.15.0` / `^8.74.0`                           | `npm run lint`, `--max-warnings=0`    |
| Prettier                   | `^3.10.1`                                        | formatting only; not part of `verify` |
| Node                       | `>=22.12.0` (`engines`)                          | test and script runtime               |

[`vitest.config.ts`](../vitest.config.ts) is kept separate from
[`vite.config.ts`](../vite.config.ts): Vite 8's `defineConfig` no longer accepts a `test`
key, and the separation also keeps the PWA plugin out of every test run. The environment is
`node` — there is no DOM environment configured, and `happy-dom` is present in
`devDependencies` but currently unused by any test. Only `tests/**/*.test.ts` is collected;
the `@shared` and `@` aliases are mirrored from the Vite config so test imports resolve the
same way the app does.

```
tests/
  support/
    db.ts          PGlite harness: prelude, migrations, seeds, grants, revokes, asUser/asAnon/asService
    fixtures.ts    seedWorkspace(): one workspace and the five-person cast
  unit/            pure domain logic, no I/O
    day.test.ts  diagram.test.ts  lesson.test.ts  present.test.ts  sheets.test.ts  time.test.ts
  integration/     against real Postgres
    rls.test.ts  quota.test.ts  backup.test.ts
```

### The fixture cast

[`tests/support/fixtures.ts`](../tests/support/fixtures.ts) seeds one workspace
(`Demo School`, `Asia/Kolkata`) and five accounts with fixed UUIDs, so a failure message
names a recognisable actor:

| Fixture     | Role          | Status               | Purpose                                              |
| ----------- | ------------- | -------------------- | ---------------------------------------------------- |
| `admin`     | `super_admin` | active               | the administrative boundary                          |
| `teacherA`  | `teacher`     | active               | owns the seeded lesson, class, topics and logs       |
| `teacherB`  | `teacher`     | active               | the colleague who must see none of it                |
| `suspended` | `teacher`     | suspended            | revocation against an existing session               |
| `outsider`  | —             | no membership at all | proves membership, not authentication, grants access |

The outsider is the case most access-control suites miss: a perfectly valid token for an
account that belongs to no workspace.

---

## 5. The suites, and what each one proves

### 5.1 `tests/integration/rls.test.ts` — 25 tests

[`rls.test.ts`](../tests/integration/rls.test.ts) is the centre of the suite. All of it runs
through `asUser` / `asAnon`, so every assertion is PostgreSQL applying a deployed policy.

- **Anonymous visitors** are refused on `lessons`, `quizzes`, `class_logs`, `subjects` and
  `memberships` — not "see zero rows", but refused by grant or policy.
- **Cross-teacher isolation.** Teacher A sees one lesson, teacher B sees none. Teacher B
  sees nothing in `class_logs`, `quiz_results`, `tasks`, `classes` or `syllabus_topics`. An
  unfiltered `update ... set title` and an unfiltered `delete from lessons` run by teacher B
  change nothing — the test then reads back through `asService` to confirm teacher A's row is
  untouched, which is the assertion that matters.
- **IDOR.** Naming teacher A's lesson id directly returns zero rows rather than a row or an
  error, so the policy and not an identifier's obscurity is what protects it.
- **Ownership cannot be asserted or transferred.** Inserting a row with someone else's
  `owner_id` is refused, and so is moving one's own row to another owner.
- **The outsider** sees nothing across `lessons`, `subjects`, `terms`, `quotes` and
  `classes`, although authenticated.
- **Suspension against an existing session.** The suspended teacher reads nothing and cannot
  write. The membership row is then flipped to `active` and access returns _without a new
  sign-in_, then flipped back and disappears again. This is the test that proves
  authorisation is re-read per request rather than carried in the token.
- **The Super Admin boundary**, in both directions: the admin can read the membership roster
  and can create a shared subject that teachers then see, but reads **zero** rows from
  `lessons`, `class_logs` and `quiz_results`. Administration does not imply reading teaching
  material. Escalation is refused in both forms — inserting a `super_admin` membership for
  oneself raises, and an unfiltered `update memberships set role = 'super_admin'` leaves the
  role as `teacher`.
- **Custom subjects.** A teacher may create a `private` subject but not a `shared` one, and
  one teacher's private subject is invisible to another.
- **Share scope**, the requirement that is easiest to get subtly wrong. Teacher A creates a
  resource pointing at a lesson; before sharing, teacher B sees neither. After one row in
  `resource_shares`, teacher B sees the resource and the lesson — **and still sees zero
  `class_logs`, zero `quiz_results`, zero `attachments`, and only their own task.** Sharing a
  lesson grants the lesson, nothing adjacent. A teacher cannot share a resource they do not
  own, and deleting the share revokes the read immediately.
- **Private attachments** are matched by storage path (`workspace/user/uuid`) in
  `storage.objects`: readable only by their owner, and an insert under another teacher's
  prefix is refused.
- **Observability tables.** A teacher sees their own `ai_usage` and not a colleague's, while
  the Super Admin sees the aggregate. `audit_events` is Super Admin readable and _not
  writable even by them_ with a user token — audit rows are written only by the service
  role. `rate_limits` is unreachable with any user token at all, which is the revoke replay
  earning its place.

### 5.2 `tests/integration/quota.test.ts` — 17 tests

[`quota.test.ts`](../tests/integration/quota.test.ts) exercises the Postgres functions
`app_ai_reserve`, `app_ai_complete`, `app_claim_reminder` and `app_rate_limit_hit` directly,
because that is where the logic lives.

- Usage is counted **on completion, not on reservation**; per-teacher and per-workspace
  limits are enforced separately, and the workspace limit binds even when the teacher has
  room; each teacher's allowance is counted independently; the count resets on a different
  date.
- **Idempotency.** The same key after completion returns `replay` with the stored response
  and writes no second `ai_usage` row. The same key while a call is in flight returns
  `in_flight`. The same key with a _different_ content hash returns `key_reused` — a client
  cannot reuse a key to smuggle different content past the quota. A key whose request failed
  may be retried and returns `allowed`. Keys are scoped per teacher, so two teachers may use
  the same key.
- **Two trade-offs are asserted rather than left implicit**, and the test names read
  oddly as a result. A request that completed with `timeout` _does_ consume quota, because
  the provider was called and a free tier counts the call. An in-flight reservation does
  _not_ occupy a slot, because the project prefers not to lose a slot to a crashed request.
  Both tests exist to pin the chosen behaviour, not to assert the behaviour their titles
  suggest.
- **Counting under repeated reservation.** With a limit of 3 and eight reservations, exactly
  3 are `allowed` and 5 are `teacher_quota`. Read the implementation before relying on this
  as a concurrency proof: the eight reservations are issued **sequentially with `await`**
  against a single PGlite connection, so no genuine interleaving occurs. What it proves is
  that the counting invariant holds across repeated reservation and completion; that
  `app_ai_reserve` holds the right lock under true parallelism is argued from its SQL and
  confirmed by the live check in §6, not by this test.
- **Reminder dedupe.** Five `app_claim_reminder` calls for the same subscription and date
  yield exactly one `true`, so overlapping cron runs cannot double-notify. The next day
  claims cleanly.
- **Rate limiting.** `app_rate_limit_hit` allows up to the limit and refuses beyond it, and
  separate buckets do not interfere.

### 5.3 `tests/integration/backup.test.ts` — 7 tests

[`backup.test.ts`](../tests/integration/backup.test.ts) imports the real table list from
[`scripts/lib/tables.mjs`](../scripts/lib/tables.mjs) — the same module
[`scripts/backup.mjs`](../scripts/backup.mjs) and [`scripts/restore.mjs`](../scripts/restore.mjs)
read — so the test and the scripts cannot drift apart.

- Every name in `TABLES` exists in the schema, and **every durable table appears in
  `TABLES`**: the public tables minus `EPHEMERAL_TABLES` must be fully covered, so a newly
  added table that nobody listed fails the build rather than being discovered during a
  restore.
- **Table ordering is load-bearing and is what the round trip actually tests.** The restore
  helper clears in reverse order and inserts in forward order; if `TABLES` were ordered
  wrongly, a child would be inserted before its parent and the foreign key would raise. Row
  counts are then compared table by table.
- **Value fidelity**: a `jsonb` lesson body survives exactly, including a deep spot check
  that the seeded diagram is still `{ kind: 'groups', groups: 3, perGroup: 4, total: 12 }`;
  a `text[]` of teaching days, a timezone and a genuinely null column all come back
  unchanged (null, not empty string); membership roles and statuses are intact.
- **Access control still works after a restore.** Policies are schema rather than data and
  survive by definition, but a restore that mangled ownership columns would show up here as a
  cross-teacher leak, so teacher B's lesson count is re-asserted as zero.

Not covered here: the live Supabase connection and storage object bytes. Both are owner-run
checks (§6).

### 5.4 `tests/unit/present.test.ts` — 14 tests

[`present.test.ts`](../tests/unit/present.test.ts) is the second security-critical suite. It
asserts on the **shape of the payload**, never on rendering, because the guarantee is that
the data is absent — not that something is styled out of view.

- The lesson projection includes `explanation`, `practice` and `objectives`, and **excludes**
  `teacher_notes` and `assessment`. A `JSON.stringify` of the whole payload is searched for
  the teacher-only text and must not contain it.
- `PRESENTABLE_SECTIONS` is derived from `SECTION_SPECS[kind].teacherOnly`, not from a
  hand-written list, and the test pins `PRESENTABLE_SECTIONS.length === SECTION_KINDS.length - 2`.
  Marking a new section `teacherOnly` removes it from the projector automatically.
- Empty sections are dropped, so a teacher does not page past blank slides.
- **Quiz answers are absent from the projector payload.** `'answer' in question` is false for
  every question; the serialised payload contains neither the rationale nor the expected
  answer nor the string `"choiceId"`. The correct choice is still present _as a choice_ — what
  must not be present is any marker of which one is right.
- `hasAnswer` is still reported, so the client can show a Reveal control without the answer
  being in the payload; a question with no answer reports `false`.
- `assertNoTeacherContent` — the runtime guard the Worker runs before the payload leaves,
  see [`worker/routes/lessons.ts`](../worker/routes/lessons.ts) — passes clean payloads,
  throws on a reintroduced teacher-only key, finds a leak nested several levels deep, and
  does not loop forever on a circular object.

### 5.5 `tests/unit/lesson.test.ts` — 15 tests

[`lesson.test.ts`](../tests/unit/lesson.test.ts) proves the sectional-regeneration
guarantee from [`shared/lesson.ts`](../shared/lesson.ts): `replaceSection` changes the named
section and leaves the others **identical by reference** (`expect(next.sections.explanation)
.toBe(body.sections.explanation)`), which is a stronger statement than deep equality. Only
the replaced section's `revision` increments. A model response mislabelled with the wrong
`kind` is pinned to the kind that was requested, so it cannot land in another section.
`sources` and `assumptions` are untouched. Every section has a per-section schema that
rejects the wrong kind, and provenance moves `ai → ai_edited` once touched without ever
downgrading `teacher` or re-marking `ai_edited`. The document schema rejects an unknown
top-level key (so nothing can be smuggled in), an unknown language, and an over-long body.
Finally, the two teacher-only sections are pinned as exactly
`['assessment', 'teacher_notes']`.

### 5.6 `tests/unit/diagram.test.ts` — 18 tests

[`diagram.test.ts`](../tests/unit/diagram.test.ts) takes the worked example as the
acceptance test: **"3 groups of 4 pencils" must show three groups of four and must match
3 × 4 = 12.** A total of 11 is rejected (`groups_total_mismatch`); a caption whose arithmetic
is simply wrong is rejected (`caption_arithmetic_wrong`); and — the case that matters most —
a caption that is _arithmetically true but describes a different picture_ (`2 x 6 = 12`
against a three-by-four diagram) is rejected as `caption_diagram_mismatch`, because a teacher
reading it aloud would be describing the wrong image. The commuted caption `4 x 3 = 12` is
accepted, since it shows the same picture; `×`, `x` and `*` are all understood; a caption with
no equation is left alone. Array products, number-line ranges, marks outside the line,
lines too dense to draw, over-shaded fraction bars and mis-sized comparison rows each have
their own code. Unknown kinds and out-of-range values are rejected by the schema itself.
`filterValidDiagrams` keeps the good pictures and reports the rest rather than failing a
whole lesson, because a retry costs a unit of a small daily quota.

### 5.7 `tests/unit/day.test.ts` — 17 tests

[`day.test.ts`](../tests/unit/day.test.ts) covers `buildTeachingDay` from
[`shared/day.ts`](../shared/day.ts): recurring weekday rules, active-from/active-until
windows on both ends, ordering by start time regardless of input order, and the three
override kinds. Cancellation removes the period and records why. A move removes it from the
original date, adds it at the target time, **preserves the original date on the moved
period**, and falls back to the original times when the move does not restate them.
Replacement keeps the slot and swaps the subject. A holiday clears the day and explains
itself; an event day still teaches. Extra periods appear on their date and sort with the
rest. Phase resolution is checked at the boundaries — a period is `in_progress` at its exact
start time and `finished` at its exact end time — and `findCurrentPeriod` picks the running
period, then the next unfinished one, then `null`.

### 5.8 `tests/unit/time.test.ts` — 17 tests

[`time.test.ts`](../tests/unit/time.test.ts) pins the conversions in
[`shared/time.ts`](../shared/time.ts) both ways. `Asia/Kolkata` is tested because a
half-hour offset breaks naive arithmetic, including the case where the local and UTC dates
differ, and every hour of a day round-trips. `Europe/London` is tested for a daylight-saving
zone, and a spring-forward time that does not exist returns the nearest valid instant rather
than throwing, because the timetable has to render on a clock-change morning. Date
validation rejects `2026-02-30` while accepting the real leap day `2024-02-29`; minute
formatting clamps rather than wrapping past midnight; calendar arithmetic crosses month and
year boundaries; `todayInZone` is checked at an hour where UTC and Kolkata disagree about
the date.

### 5.9 `tests/unit/sheets.test.ts` — 19 tests

[`sheets.test.ts`](../tests/unit/sheets.test.ts) covers
[`worker/sheets/read.ts`](../worker/sheets/read.ts) and
[`worker/sheets/write.ts`](../worker/sheets/write.ts), the one part of the Worker with unit
tests, because they parse hostile input. An xlsx round trip preserves Telugu text, keeps
`007` as text rather than a number, and survives XML-escaping characters. **Formula
injection** is neutralised for every trigger character (`=`, `+`, `-`, `@`, tab, carriage
return) in both the CSV and the xlsx writer, while ordinary text — including `3 x 4 = 12` and
Telugu — is left untouched. CSV quoting and the UTF-8 BOM are checked, as is reading quoted
fields with embedded commas and escaped quotes. The hostile-input guards reject a non-zip, a
zip with no worksheet, a zip with too many entries and an oversized file _before inflating
it_; an external XML entity is left as literal `&xxe;` rather than expanded.
`attachmentDisposition` strips path separators and cannot be used to inject a response
header.

---

## 6. Checks that must be run against the live stack

These are the gaps the harness cannot close. They are run by the operator against a real
Supabase project and a deployed Worker, and they are referenced from
[`tests/support/db.ts`](../tests/support/db.ts) and
[`tests/integration/backup.test.ts`](../tests/integration/backup.test.ts) as the place their
limits are recorded.

1. **The claim shape.** Sign in as a teacher, and confirm that the Supabase access token's
   `sub` is the account's `auth.users.id` and that a PostgREST query made with that token
   returns the teacher's own rows and only those. This is the single assumption §3 cannot
   prove. Everything else here is downstream of it.
2. **Suspension end to end.** Suspend a teacher in the admin screen while that teacher has
   an open session, and confirm their next request fails with `account_suspended` rather
   than succeeding until the token expires.
3. **Quota under real concurrency.** Submit several AI requests in parallel from more than
   one device against a lowered workspace limit, and confirm the allowed count never exceeds
   it. The sequential test in §5.2 does not establish this.
4. **A real restore.** Run `npm run backup` against the live project, restore into a
   scratch project with `npm run restore`, and confirm row counts, a lesson body, and that
   signing in as a teacher shows their own material and no one else's. Storage object bytes
   are backed up and verified separately from the table export.
5. **The AI provider.** One request of each assistant mode against the configured Gemini
   model, confirming that a refusal, a timeout and a malformed response each surface as the
   intended error code and that no prompt or lesson text appears in the Worker logs.
6. **Push delivery.** Subscribe on a real device and confirm one reminder arrives, once.

---

## 7. Coverage posture

What is deliberately **not** unit-tested, and why:

- **Worker route handlers** ([`worker/routes/`](../worker/routes)). They are thin: validate
  with a Zod schema from [`shared/api.ts`](../shared/api.ts), derive ownership from the
  session, call PostgREST, shape a response. The parts worth testing are the schema (tested
  through the domain suites) and the policy (tested in `rls.test.ts`). An HTTP-level test
  would mostly assert that the Supabase client was called with the arguments it was called
  with.
- **React components and screens** ([`src/`](../src)). No component test is attached to a
  rendered tree, because the guarantees that matter are enforced before the data reaches a
  component — `toPresentation` removes teacher content at the data layer, and
  `present.test.ts` asserts its absence from the payload. A test asserting that a component
  does not render a field it was never given adds no safety. The cost of this position is
  stated plainly in §8.
- **`shared/api.ts` request schemas** are not tested one by one. They are composed from the
  same primitives and the same `.strict()` rule throughout, and the two schemas with
  interesting internal structure — `LessonBodySchema` and `DiagramSchema` — are tested in
  depth.
- **`src/lib/offline.ts`** is not tested: IndexedDB has no Node implementation in use here,
  and faking it would test the fake. Its read-back verification is designed so that a
  failure reports `ready: false` rather than silently producing a blank lesson, and it is
  exercised by the device check in §6.
- **The service-worker precache** is not tested; it is _asserted at build time_.
  [`scripts/build-sw.mjs`](../scripts/build-sw.mjs) injects the manifest after the client
  build and then exits non-zero if the placeholder was not replaced, if `index.html`, a
  `.js` or a `.css` is missing from the manifest, or if fewer than three files were
  precached. A silent empty precache is what that check defends against. The current
  production build precaches **8 files, about 666 KiB**.
- **No coverage threshold is configured.** No `--coverage` run is part of `verify`, and no
  percentage is tracked. The suite is judged by whether the properties in §1 are pinned, not
  by a number.

Security-critical code that is **not** covered by any automated test deserves naming rather
than burying: JWT verification and the `alg` allowlist in
[`worker/auth.ts`](../worker/auth.ts), the VAPID signing in
[`worker/push/vapid.ts`](../worker/push/vapid.ts), the log allowlist in
[`worker/log.ts`](../worker/log.ts), the CSP and bounded body parsing in
[`worker/http.ts`](../worker/http.ts), and the PostgREST filter encoding in
[`worker/supabase.ts`](../worker/supabase.ts). Each is commented at the point of
implementation and reviewed by reading; none is proven by a test. This is the largest known
gap in the suite.

---

## 8. Not covered by automated tests

Stated flatly, so nobody infers coverage from a green run:

- **No browser or end-to-end tests.** No Playwright, Cypress or WebDriver. No test drives
  sign-in, the editor, Class Mode or the admin screens through a browser.
- **No visual regression testing.** No screenshots, no snapshot comparison. Layout,
  contrast, print output and the projector's legibility from the back of a classroom are
  checked by looking.
- **No test against a real Supabase connection.** Every database test runs against PGlite.
  GoTrue, PostgREST itself, Supabase Storage and the hosted policy engine are never
  contacted by the suite.
- **No real Gemini call.** The provider adapter in [`worker/ai/`](../worker/ai) is never
  invoked against the live API. Prompt construction, response repair and the provider's
  refusal paths are unproven by tests.
- **No Android device test and no airplane-mode test.** Installability, the app shell
  opening with no connection, IndexedDB behaviour under a locked-down Android
  configuration, and clearing downloads on account switch are all manual.
- **No push delivery test.** `app_claim_reminder` dedupe is tested; whether a notification
  actually arrives on a device is not.
- **No load, soak or performance testing.** No concurrent-user figure, no latency budget and
  no quota behaviour under sustained parallel load is established by any test.
- **No accessibility audit in CI.** ARIA attributes are written deliberately in
  [`src/components/ui.tsx`](../src/components/ui.tsx) but nothing checks them automatically.
- **No dependency or container scanning in CI.** `npm audit` is run by hand; it currently
  reports **0 vulnerabilities**.

---

## 9. Commands

| Command                | What it does                                                                          |
| ---------------------- | ------------------------------------------------------------------------------------- |
| `npm test`             | the whole suite once (`vitest run`) — 9 files, 149 tests                              |
| `npm run test:watch`   | the suite in watch mode while working                                                 |
| `npm run test:rls`     | only `tests/integration`, verbose reporter — the fast loop when changing a policy     |
| `npm run lint`         | ESLint over the repository, `--max-warnings=0`                                        |
| `npm run typecheck`    | `tsc --noEmit` against **both** projects, `tsconfig.json` then `tsconfig.worker.json` |
| `npm run build`        | client build, then `scripts/build-sw.mjs` with its precache assertions                |
| `npm run verify`       | lint → typecheck → test → build, in that order; the gate before any commit            |
| `npm run format:check` | Prettier check; not part of `verify`                                                  |

`npm run deploy` runs `verify` before `wrangler deploy`, so a failing test blocks a
deployment rather than merely reporting.

When a policy changes, `npm run test:rls` is the loop; when a shared domain module changes,
`npm run test:watch` is. `npm run verify` is what must pass before the work is considered
finished.

---

## 10. Definition of Done

A change is done when all of the following hold.

- [ ] `npm run verify` exits 0 — lint with no warnings, both TypeScript projects clean, all
      tests passing, and the build producing a service worker whose precache manifest
      contains the app shell.
- [ ] New behaviour that is security-relevant, or that the application's guarantees depend
      on, has a test that would fail without the change. For a policy change, that test is in
      `tests/integration/`, not a unit test.
- [ ] A new or changed RLS policy is covered from **both** sides: the identity that should be
      allowed, and at least one that must be refused — including the anonymous and
      no-workspace cases where they apply.
- [ ] Nothing has been added to the presentation projection without a test asserting what a
      class can and cannot see. New teacher-only material is marked `teacherOnly` in
      `SECTION_SPECS` rather than filtered at a call site.
- [ ] Every new request schema is `.strict()`, carries no ownership-bearing field, and takes
      its bounds from `LIMITS` in [`shared/constants.ts`](../shared/constants.ts).
- [ ] A new durable table is added to `TABLES` in
      [`scripts/lib/tables.mjs`](../scripts/lib/tables.mjs) in dependency order, or to
      `EPHEMERAL_TABLES` with a reason. `backup.test.ts` fails otherwise.
- [ ] A new log call uses only fields on `LogFields`; anything else is dropped silently, so
      adding a field means adding it to the allowlist deliberately.
- [ ] A trade-off, or a decision a later reader would otherwise reverse, is recorded as a
      comment at the point of implementation — not in a commit message.
- [ ] Anything this suite cannot prove is added to §6 or §8 rather than left to be
      rediscovered.
