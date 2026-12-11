# Database

The schema as it is defined in [supabase/migrations](../supabase/migrations), read
migration by migration. Column lists, constraints, indexes and functions below are
transcribed from those files; nothing is inferred.

Related reading: the access model is summarised in
[docs/ARCHITECTURE.md](ARCHITECTURE.md) §9.2, the endpoints that write each table are in
[docs/API.md](API.md), and the reasoning behind particular shapes is in
[docs/REFERENCES.md](REFERENCES.md) and [docs/adr](adr/).

---

## 1. Engine and hosting

PostgreSQL, hosted by Supabase. The database is reached in three ways:

| Caller                       | Route                                      | Identity                                                                                                                                                                                                                                          |
| ---------------------------- | ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Worker, ordinary data access | PostgREST (`/rest/v1/…`)                   | the teacher's own JWT, so RLS applies — `userClient` in [worker/supabase.ts](../worker/supabase.ts)                                                                                                                                               |
| Worker, privileged paths     | PostgREST                                  | the service-role key, which bypasses RLS — `serviceClient`, used in only five modules                                                                                                                                                             |
| Operator scripts             | direct `pg` connection over `DATABASE_URL` | the connection owner — [scripts/db-migrate.mjs](../scripts/db-migrate.mjs), [scripts/bootstrap-super-admin.mjs](../scripts/bootstrap-super-admin.mjs), [scripts/backup.mjs](../scripts/backup.mjs), [scripts/restore.mjs](../scripts/restore.mjs) |

Supabase Auth owns `auth.users`; the application stores no password, no session and no
identity provider detail. Supabase Storage holds one private bucket, `attachments`
([supabase/migrations/0007_storage.sql](../supabase/migrations/0007_storage.sql)).

Extensions: none are created by these migrations. `gen_random_uuid()` is used as the
default for most primary keys, which Supabase provides by default.

---

## 2. Naming conventions

As actually used throughout the migrations:

- **Tables** are plural, `snake_case`: `schedule_slots`, `quiz_question_results`. One
  exception in spirit rather than form: `rate_limits` has no surrogate key.
- **Columns** are `snake_case`. Foreign keys end in `_id`: `workspace_id`, `owner_id`,
  `subject_id`, `class_id`, `topic_id`, `term_id`, `lesson_id`, `quiz_id`, `slot_id`,
  `result_id`, `attachment_id`, `subscription_id`, `actor_id`, `user_id`, `replacement_subject_id`.
- **Timestamps** are `timestamptz` and are named `created_at` and `updated_at`. Every
  table has `created_at`. `updated_at` exists only on tables that are edited in place,
  and is maintained by the `app_touch_updated_at` trigger rather than by the
  application. Append-only tables (`quotes`, `carry_forwards`, `quiz_question_results`,
  `ai_usage`, `ai_requests`, `audit_events`, `reminder_runs`, `import_previews`,
  `attachments`, `resource_shares`) have no `updated_at`.
- **Event timestamps** are named for the event: `invited_at`, `activated_at`,
  `suspended_at`, `onboarded_at`, `shared_at`, `completed_at`, `resolved_at`,
  `expires_at`, `last_success_at`.
- **Dates** without a time are `date`: `start_date`, `end_date`, `taken_on`,
  `taught_on`, `due_date`, `original_date`, `moved_to_date`, `used_on`, `run_date`,
  `active_from`, `active_until`, `from_period_date`, `to_period_date`, `period_date`.
- **Clock times** are `time` (local to the workspace timezone, never an instant):
  `start_time`, `end_time`, `moved_to_start_time`, `moved_to_end_time`,
  `reminder_time`. The rationale is in
  [ADR-003](adr/ADR-003-local-times-not-instants.md); the Worker converts the
  `HH:MM:SS` PostgREST returns to `HH:MM` with `toLocalTime` in
  [worker/routes/schedule.ts](../worker/routes/schedule.ts).
- **Bilingual columns** take a `_te` suffix for the Telugu variant: `name_te`,
  `title_te`, `text_te`.
- **Booleans** are adjectives or past participles without a prefix: `archived`,
  `active`, `enabled`, `completed`.
- **Counts** end in `_count`: `present_count`, `correct_count`, `incorrect_count`,
  `failure_count`. Byte sizes end in `_bytes`.
- **Enum types** are singular and `snake_case`: `app_role`, `membership_status`,
  `content_status`, `output_language`, `weekday`, `exception_kind`,
  `calendar_day_kind`, `topic_status`, `subject_visibility`.
- **Functions** are prefixed `app_`: `app_membership`, `app_is_active_member`,
  `app_rate_limit_hit`, `app_ai_reserve` and so on. The prefix makes an application
  function distinguishable from anything Supabase ships.
- **Constraints** are named `<table>_<meaning>`: `memberships_unique_user`,
  `lessons_period_pair`, `exceptions_cancel_clean`. **Indexes** end in `_idx`.
  **Triggers** end in `_touch` or `_version`.
- **Policies** are named `<table>_<action>[_<scope>]`:
  `subjects_select`, `subjects_insert_own`, `lessons_select_shared`,
  `audit_select_admin`.

---

## 3. Enumerated types

All nine are created in
[supabase/migrations/0001_core.sql](../supabase/migrations/0001_core.sql) and mirrored
in [shared/constants.ts](../shared/constants.ts) and
[shared/day.ts](../shared/day.ts).

| Type                 | Values                                                   | Mirrored in                                    |
| -------------------- | -------------------------------------------------------- | ---------------------------------------------- |
| `app_role`           | `super_admin`, `teacher`                                 | `ROLES`                                        |
| `membership_status`  | `invited`, `active`, `suspended`                         | `MEMBERSHIP_STATUSES`                          |
| `content_status`     | `draft`, `approved`, `archived`                          | `CONTENT_STATUSES`                             |
| `output_language`    | `en`, `te`, `both`                                       | `LANGUAGES`                                    |
| `weekday`            | `monday` … `sunday`                                      | `WEEKDAYS`                                     |
| `exception_kind`     | `cancelled`, `moved`, `replaced`                         | `EXCEPTION_KINDS` in `shared/day.ts`           |
| `calendar_day_kind`  | `holiday`, `non_teaching`, `event`                       | `CALENDAR_DAY_KINDS` in `shared/day.ts`        |
| `topic_status`       | `not_started`, `in_progress`, `taught`, `needs_revision` | `UpdateTopicProgressSchema` in `shared/api.ts` |
| `subject_visibility` | `private`, `shared`                                      | `CreateSubjectSchema` in `shared/api.ts`       |

Note that four value sets are **not** Postgres enums but text columns with a CHECK
constraint instead: `tasks.category`, `carry_forwards.reason`, `resources.kind`, and the
status/decision columns on `ai_usage`, `ai_requests`, `audit_events.outcome`,
`reminder_runs.status` and `import_previews.kind`. They are listed with their tables
below.

---

## 4. Tables

### 4.1 Core — [0001_core.sql](../supabase/migrations/0001_core.sql)

#### `workspaces`

One school. The product launches with a single row, but every table carries
`workspace_id` and every policy tests it, so the schema is multi-workspace throughout.

| Column                     | Type              | Notes                              |
| -------------------------- | ----------------- | ---------------------------------- |
| `id`                       | `uuid`            | PK, `gen_random_uuid()`            |
| `name`                     | `text`            | not null, trimmed length 1–120     |
| `timezone`                 | `text`            | not null, default `'Asia/Kolkata'` |
| `teaching_days`            | `weekday[]`       | not null, default Monday–Saturday  |
| `default_language`         | `output_language` | not null, default `'en'`           |
| `ai_per_teacher_per_day`   | `integer`         | default null, 0–500                |
| `ai_per_workspace_per_day` | `integer`         | default null, 0–2000               |
| `created_at`, `updated_at` | `timestamptz`     | not null, default `now()`          |

These columns represent optional daily caps read by `app_ai_reserve`. The
Super Admin can change them through `PATCH /api/admin/settings`. A null value
leaves that scope uncapped, while zero pauses AI for it.

#### `profiles`

One row per auth user, holding preferences only. Identity stays in `auth.users`.

| Column                     | Type              | Notes                                          |
| -------------------------- | ----------------- | ---------------------------------------------- |
| `id`                       | `uuid`            | PK, FK → `auth.users(id)` `ON DELETE CASCADE`  |
| `display_name`             | `text`            | not null, default `''`, max 120                |
| `preferred_language`       | `output_language` | not null, default `'en'`                       |
| `onboarded_at`             | `timestamptz`     | nullable — null means onboarding is unfinished |
| `created_at`, `updated_at` | `timestamptz`     | not null, default `now()`                      |

Created automatically by the `app_handle_new_user` trigger on `auth.users`, so the
application never has to insert one on a path where it might lack permission.

#### `memberships`

The authority on who may do what. Server-controlled: no API path lets a client write
`role` or `status`, and there is no RLS insert, update or delete policy at all.

| Column                         | Type                | Notes                                                                                    |
| ------------------------------ | ------------------- | ---------------------------------------------------------------------------------------- |
| `id`                           | `uuid`              | PK                                                                                       |
| `workspace_id`                 | `uuid`              | not null, FK → `workspaces` `ON DELETE CASCADE`                                          |
| `user_id`                      | `uuid`              | nullable, FK → `auth.users` `ON DELETE CASCADE`; null while an invitation is outstanding |
| `invited_email`                | `text`              | nullable; CHECK requires it to equal `lower(invited_email)`                              |
| `role`                         | `app_role`          | not null, default `'teacher'`                                                            |
| `status`                       | `membership_status` | not null, default `'invited'`                                                            |
| `invited_at`                   | `timestamptz`       | not null, default `now()`                                                                |
| `activated_at`, `suspended_at` | `timestamptz`       | nullable                                                                                 |
| `suspended_reason`             | `text`              | nullable, max 300                                                                        |
| `created_at`, `updated_at`     | `timestamptz`       | not null, default `now()`                                                                |

### 4.2 Curriculum — [0002_curriculum.sql](../supabase/migrations/0002_curriculum.sql)

The design rule stated at the top of that file: there are **no subject-specific
columns, tables or enums anywhere in the schema**. A subject is a row, so a subject a
teacher invents today is the same shape as a seeded one and flows through planning, AI,
quizzes, Class Mode, offline and import/export unchanged.

#### `subjects`

| Column                     | Type                 | Notes                                                                                                                                             |
| -------------------------- | -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`                       | `uuid`               | PK                                                                                                                                                |
| `workspace_id`             | `uuid`               | not null, FK → `workspaces` CASCADE                                                                                                               |
| `owner_id`                 | `uuid`               | nullable, FK → `auth.users` CASCADE. Null means a shared catalogue entry managed by the Super Admin; non-null means one teacher's private subject |
| `code`                     | `text`               | not null, CHECK `~ '^[a-z0-9][a-z0-9_-]{1,39}$'`                                                                                                  |
| `name`                     | `text`               | not null, trimmed 1–80                                                                                                                            |
| `name_te`                  | `text`               | not null, default `''`, max 80                                                                                                                    |
| `colour`                   | `text`               | not null, default `'#1f5f4f'`, CHECK `~ '^#[0-9a-fA-F]{6}$'`                                                                                      |
| `visibility`               | `subject_visibility` | not null, default `'private'`                                                                                                                     |
| `archived`                 | `boolean`            | not null, default `false`                                                                                                                         |
| `created_at`, `updated_at` | `timestamptz`        | not null, default `now()`                                                                                                                         |

#### `classes`

| Column                     | Type          | Notes                                              |
| -------------------------- | ------------- | -------------------------------------------------- |
| `id`                       | `uuid`        | PK                                                 |
| `workspace_id`             | `uuid`        | not null, FK → `workspaces` CASCADE                |
| `owner_id`                 | `uuid`        | not null, FK → `auth.users` CASCADE                |
| `subject_id`               | `uuid`        | not null, FK → `subjects` **`ON DELETE RESTRICT`** |
| `name`                     | `text`        | not null, trimmed 1–80                             |
| `grade`                    | `text`        | not null, trimmed 1–20                             |
| `section`                  | `text`        | not null, default `''`, max 20                     |
| `archived`                 | `boolean`     | not null, default `false`                          |
| `created_at`, `updated_at` | `timestamptz` | not null, default `now()`                          |

`authenticated` and `anon` have no `DELETE` or `TRUNCATE` privilege on this table
(migration `0039`): a class delete cascades to logs, results, slots and extra periods.
Classes are archived.

#### `terms`

Workspace-wide academic calendar, managed by the Super Admin.

| Column                     | Type          | Notes                               |
| -------------------------- | ------------- | ----------------------------------- |
| `id`                       | `uuid`        | PK                                  |
| `workspace_id`             | `uuid`        | not null, FK → `workspaces` CASCADE |
| `name`                     | `text`        | not null, trimmed 1–60              |
| `start_date`, `end_date`   | `date`        | not null                            |
| `created_at`, `updated_at` | `timestamptz` | not null, default `now()`           |

#### `syllabus_topics`

| Column                     | Type           | Notes                                                                        |
| -------------------------- | -------------- | ---------------------------------------------------------------------------- |
| `id`                       | `uuid`         | PK                                                                           |
| `workspace_id`             | `uuid`         | not null, FK → `workspaces` CASCADE                                          |
| `owner_id`                 | `uuid`         | not null, FK → `auth.users` CASCADE                                          |
| `subject_id`               | `uuid`         | not null, FK → `subjects` RESTRICT                                           |
| `class_id`                 | `uuid`         | nullable, FK → `classes` `ON DELETE SET NULL`                                |
| `term_id`                  | `uuid`         | nullable, FK → `terms` SET NULL                                              |
| `unit`                     | `text`         | not null, default `''`, max 120                                              |
| `title`                    | `text`         | not null, trimmed 1–200                                                      |
| `title_te`                 | `text`         | not null, default `''`, max 200                                              |
| `objectives`               | `jsonb`        | not null, default `'[]'`; must be an array of at most 10 entries             |
| `sequence`                 | `integer`      | not null, default 0, 0–999                                                   |
| `status`                   | `topic_status` | not null, default `'not_started'`                                            |
| `created_at`, `updated_at` | `timestamptz`  | not null, default `now()`                                                    |
| `deleted_at`               | `timestamptz`  | nullable — null means live; set means in the trash, purged 7 days later (§9) |

### 4.3 Schedule — [0003_schedule.sql](../supabase/migrations/0003_schedule.sql)

Four separate tables rather than one generic "exception" table. The file records that a
single generic table made the Today query unreadable when drafted.

#### `schedule_slots`

The recurring weekly pattern.

| Column                        | Type          | Notes                                                                            |
| ----------------------------- | ------------- | -------------------------------------------------------------------------------- |
| `id`                          | `uuid`        | PK                                                                               |
| `workspace_id`                | `uuid`        | not null, FK → `workspaces` CASCADE                                              |
| `owner_id`                    | `uuid`        | not null, FK → `auth.users` CASCADE                                              |
| `class_id`                    | `uuid`        | not null, FK → `classes` CASCADE                                                 |
| `subject_id`                  | `uuid`        | not null, FK → `subjects` RESTRICT                                               |
| `weekday`                     | `weekday`     | not null                                                                         |
| `start_time`, `end_time`      | `time`        | not null                                                                         |
| `period_label`                | `text`        | not null, default `''`, max 40                                                   |
| `room`                        | `text`        | nullable, max 40                                                                 |
| `active_from`, `active_until` | `date`        | nullable — a rule can be retired without deleting the history that references it |
| `created_at`, `updated_at`    | `timestamptz` | not null, default `now()`                                                        |

#### `period_exceptions`

One slot, one date. `original_date` is never rewritten, which is what preserves "what
changed, and the date it was originally on".

| Column                                     | Type             | Notes                                   |
| ------------------------------------------ | ---------------- | --------------------------------------- |
| `id`                                       | `uuid`           | PK                                      |
| `workspace_id`                             | `uuid`           | not null, FK → `workspaces` CASCADE     |
| `owner_id`                                 | `uuid`           | not null, FK → `auth.users` CASCADE     |
| `slot_id`                                  | `uuid`           | not null, FK → `schedule_slots` CASCADE |
| `original_date`                            | `date`           | not null                                |
| `kind`                                     | `exception_kind` | not null                                |
| `moved_to_date`                            | `date`           | nullable                                |
| `moved_to_start_time`, `moved_to_end_time` | `time`           | nullable                                |
| `replacement_subject_id`                   | `uuid`           | nullable, FK → `subjects` SET NULL      |
| `note`                                     | `text`           | nullable, max 300                       |
| `created_at`, `updated_at`                 | `timestamptz`    | not null, default `now()`               |

#### `calendar_days`

Workspace-wide: a holiday or non-teaching day applies to everyone.

| Column                     | Type                | Notes                               |
| -------------------------- | ------------------- | ----------------------------------- |
| `id`                       | `uuid`              | PK                                  |
| `workspace_id`             | `uuid`              | not null, FK → `workspaces` CASCADE |
| `date`                     | `date`              | not null                            |
| `kind`                     | `calendar_day_kind` | not null                            |
| `label`                    | `text`              | not null, trimmed 1–120             |
| `created_at`, `updated_at` | `timestamptz`       | not null, default `now()`           |

A `kind` of `event` does **not** cancel teaching: `buildTeachingDay` in
[shared/day.ts](../shared/day.ts) treats `isTeachingDay` as true for `event` and false
for `holiday` and `non_teaching`, and the reminder sweep applies the same rule.

#### `extra_periods`

A one-off period that is not in the weekly pattern — a cover lesson, a catch-up.

| Column                     | Type          | Notes                               |
| -------------------------- | ------------- | ----------------------------------- |
| `id`                       | `uuid`        | PK                                  |
| `workspace_id`             | `uuid`        | not null, FK → `workspaces` CASCADE |
| `owner_id`                 | `uuid`        | not null, FK → `auth.users` CASCADE |
| `class_id`                 | `uuid`        | not null, FK → `classes` CASCADE    |
| `subject_id`               | `uuid`        | not null, FK → `subjects` RESTRICT  |
| `date`                     | `date`        | not null                            |
| `start_time`, `end_time`   | `time`        | not null                            |
| `period_label`             | `text`        | not null, default `''`, max 40      |
| `room`                     | `text`        | nullable, max 40                    |
| `note`                     | `text`        | nullable, max 300                   |
| `created_at`, `updated_at` | `timestamptz` | not null, default `now()`           |

There is **no API endpoint that creates, reads or deletes an `extra_periods` row.** The
table is read by `loadTeachingDays`, and RLS policies exist for it, but no route in
[worker/routes](../worker/routes) writes it. Rows can currently arrive only through
direct SQL or seeding.

#### `carry_forwards`

"This topic was not finished — pick it up here." An explicit record rather than a queue
remap, so the reason and the original date survive any number of further moves.

| Column                               | Type          | Notes                                                                                      |
| ------------------------------------ | ------------- | ------------------------------------------------------------------------------------------ |
| `id`                                 | `uuid`        | PK                                                                                         |
| `workspace_id`                       | `uuid`        | not null, FK → `workspaces` CASCADE                                                        |
| `owner_id`                           | `uuid`        | not null, FK → `auth.users` CASCADE                                                        |
| `topic_id`                           | `uuid`        | not null, FK → `syllabus_topics` CASCADE                                                   |
| `from_period_date`, `to_period_date` | `date`        | not null                                                                                   |
| `to_period_key`                      | `text`        | not null, length 1–120 — the `ResolvedPeriod` key                                          |
| `reason`                             | `text`        | not null, CHECK in (`not_covered`, `ran_out_of_time`, `class_cancelled`, `needs_revision`) |
| `note`                               | `text`        | not null, default `''`, max 300                                                            |
| `resolved_at`                        | `timestamptz` | nullable — null means still open                                                           |
| `created_at`                         | `timestamptz` | not null, default `now()`                                                                  |

No endpoint sets `resolved_at`; it is written only by direct SQL. `GET /api/carry-forward`
returns rows where it `is null`.

### 4.4 Content — [0004_content.sql](../supabase/migrations/0004_content.sql)

The structural rule stated at the top of that file: `resource_shares` can only ever
name a `resources` row, and `resources.kind` is restricted to `lesson`, `quiz`,
`worksheet`, `link` or `file`. There is **no row shape in which a `class_logs` or a
`quiz_results` row can be shared**, so "sharing a lesson leaked the class notes" is
unrepresentable rather than being a policy mistake waiting to happen.

#### `lessons`

| Column                     | Type             | Notes                                                                        |
| -------------------------- | ---------------- | ---------------------------------------------------------------------------- |
| `id`                       | `uuid`           | PK                                                                           |
| `workspace_id`             | `uuid`           | not null, FK → `workspaces` CASCADE                                          |
| `owner_id`                 | `uuid`           | not null, FK → `auth.users` CASCADE                                          |
| `subject_id`               | `uuid`           | not null, FK → `subjects` RESTRICT                                           |
| `class_id`                 | `uuid`           | nullable, FK → `classes` SET NULL                                            |
| `topic_id`                 | `uuid`           | nullable, FK → `syllabus_topics` SET NULL                                    |
| `term_id`                  | `uuid`           | nullable, FK → `terms` SET NULL                                              |
| `title`                    | `text`           | not null, trimmed 1–200                                                      |
| `period_key`               | `text`           | nullable, max 120 — `slot:<uuid>:<date>` or `extra:<uuid>`                   |
| `period_date`              | `date`           | nullable                                                                     |
| `duration_minutes`         | `integer`        | not null, default 40, 5–240                                                  |
| `body`                     | `jsonb`          | not null — the section-keyed `LessonBody`                                    |
| `status`                   | `content_status` | not null, default `'draft'`                                                  |
| `version`                  | `integer`        | not null, default 0 — optimistic concurrency, maintained by trigger          |
| `created_at`, `updated_at` | `timestamptz`    | not null, default `now()`                                                    |
| `deleted_at`               | `timestamptz`    | nullable — null means live; set means in the trash, purged 7 days later (§9) |

#### `quizzes`

| Column                     | Type             | Notes                                                                        |
| -------------------------- | ---------------- | ---------------------------------------------------------------------------- |
| `id`                       | `uuid`           | PK                                                                           |
| `workspace_id`             | `uuid`           | not null, FK → `workspaces` CASCADE                                          |
| `owner_id`                 | `uuid`           | not null, FK → `auth.users` CASCADE                                          |
| `subject_id`               | `uuid`           | not null, FK → `subjects` RESTRICT                                           |
| `class_id`                 | `uuid`           | nullable, FK → `classes` SET NULL                                            |
| `topic_id`                 | `uuid`           | nullable, FK → `syllabus_topics` SET NULL                                    |
| `term_id`                  | `uuid`           | nullable, FK → `terms` SET NULL                                              |
| `lesson_id`                | `uuid`           | nullable, FK → `lessons` SET NULL                                            |
| `title`                    | `text`           | not null, trimmed 1–200                                                      |
| `body`                     | `jsonb`          | not null — `QuizBody`, **including the answer key**                          |
| `status`                   | `content_status` | not null, default `'draft'`                                                  |
| `version`                  | `integer`        | not null, default 0                                                          |
| `created_at`, `updated_at` | `timestamptz`    | not null, default `now()`                                                    |
| `deleted_at`               | `timestamptz`    | nullable — null means live; set means in the trash, purged 7 days later (§9) |

The answer key is never served to a student-facing view: `toPresentationQuiz` in
[shared/present.ts](../shared/present.ts) builds the projector payload without it, and
the teacher's reveal goes to a separate endpoint.

#### `quiz_results`

Class level only. There is no student table and no student identity column anywhere in
this schema — see [ADR-004](adr/ADR-004-no-student-records.md).

| Column                     | Type           | Notes                                                         |
| -------------------------- | -------------- | ------------------------------------------------------------- |
| `id`                       | `uuid`         | PK                                                            |
| `workspace_id`             | `uuid`         | not null, FK → `workspaces` CASCADE                           |
| `owner_id`                 | `uuid`         | not null, FK → `auth.users` CASCADE                           |
| `quiz_id`                  | `uuid`         | not null, FK → `quizzes` CASCADE                              |
| `class_id`                 | `uuid`         | not null, FK → `classes` CASCADE                              |
| `term_id`                  | `uuid`         | nullable, FK → `terms` SET NULL                               |
| `taken_on`                 | `date`         | not null                                                      |
| `present_count`            | `integer`      | not null, 0–500 — the denominator, stored rather than implied |
| `average_percent`          | `numeric(5,2)` | nullable, 0–100 — null means "not recorded", not zero         |
| `notes`                    | `text`         | not null, default `''`, max 5000                              |
| `created_at`, `updated_at` | `timestamptz`  | not null, default `now()`                                     |

#### `quiz_question_results`

| Column            | Type      | Notes                                                                  |
| ----------------- | --------- | ---------------------------------------------------------------------- |
| `id`              | `uuid`    | PK                                                                     |
| `result_id`       | `uuid`    | not null, FK → `quiz_results` CASCADE                                  |
| `question_id`     | `text`    | not null, length 1–64 — the id inside the quiz body, not a foreign key |
| `correct_count`   | `integer` | not null, 0–500                                                        |
| `incorrect_count` | `integer` | not null, 0–500                                                        |

This is the only application table with **no** `workspace_id` and no `created_at`. Its
tenancy is derived: every policy on it tests ownership of the parent `quiz_results` row.

#### `class_logs`

Private to the teacher who wrote them, and never shareable.

| Column                     | Type          | Notes                                     |
| -------------------------- | ------------- | ----------------------------------------- |
| `id`                       | `uuid`        | PK                                        |
| `workspace_id`             | `uuid`        | not null, FK → `workspaces` CASCADE       |
| `owner_id`                 | `uuid`        | not null, FK → `auth.users` CASCADE       |
| `class_id`                 | `uuid`        | not null, FK → `classes` CASCADE          |
| `subject_id`               | `uuid`        | not null, FK → `subjects` RESTRICT        |
| `topic_id`                 | `uuid`        | nullable, FK → `syllabus_topics` SET NULL |
| `term_id`                  | `uuid`        | nullable, FK → `terms` SET NULL           |
| `lesson_id`                | `uuid`        | nullable, FK → `lessons` SET NULL         |
| `taught_on`                | `date`        | not null                                  |
| `what_was_taught`          | `text`        | not null, default `''`, max 5000          |
| `what_worked`              | `text`        | not null, default `''`, max 5000          |
| `common_mistakes`          | `text`        | not null, default `''`, max 5000          |
| `next_step`                | `text`        | not null, default `''`, max 5000          |
| `created_at`, `updated_at` | `timestamptz` | not null, default `now()`                 |

#### `tasks`

| Column                     | Type          | Notes                                                                                                                |
| -------------------------- | ------------- | -------------------------------------------------------------------------------------------------------------------- |
| `id`                       | `uuid`        | PK                                                                                                                   |
| `workspace_id`             | `uuid`        | not null, FK → `workspaces` CASCADE                                                                                  |
| `owner_id`                 | `uuid`        | not null, FK → `auth.users` CASCADE                                                                                  |
| `class_id`                 | `uuid`        | nullable, FK → `classes` SET NULL                                                                                    |
| `lesson_id`                | `uuid`        | nullable, FK → `lessons` SET NULL                                                                                    |
| `title`                    | `text`        | not null, trimmed 1–200                                                                                              |
| `category`                 | `text`        | not null, default `'other'`, CHECK in (`worksheet_prep`, `marking`, `school_event`, `meeting`, `follow_up`, `other`) |
| `due_date`                 | `date`        | nullable                                                                                                             |
| `notes`                    | `text`        | not null, default `''`, max 5000                                                                                     |
| `remind_at`                | `timestamptz` | nullable. A one-shot push reminder; null means none set (migration 0036)                                             |
| `reminder_sent_at`         | `timestamptz` | nullable. Set once by `app_claim_task_reminder`, never by a client — see §12.3                                       |
| `completed`                | `boolean`     | not null, default `false`                                                                                            |
| `completed_at`             | `timestamptz` | nullable                                                                                                             |
| `created_at`, `updated_at` | `timestamptz` | not null, default `now()`                                                                                            |

#### `quotes`

A curated, workspace-wide library for the board quote on the Today screen. Attribution
is stored where it is known and left empty otherwise, rather than guessed.

| Column         | Type          | Notes                               |
| -------------- | ------------- | ----------------------------------- |
| `id`           | `uuid`        | PK                                  |
| `workspace_id` | `uuid`        | not null, FK → `workspaces` CASCADE |
| `text_en`      | `text`        | not null, default `''`, max 500     |
| `text_te`      | `text`        | not null, default `''`, max 500     |
| `attribution`  | `text`        | not null, default `''`, max 160     |
| `active`       | `boolean`     | not null, default `true`            |
| `created_at`   | `timestamptz` | not null, default `now()`           |

#### `resources`

| Column                     | Type              | Notes                                                                        |
| -------------------------- | ----------------- | ---------------------------------------------------------------------------- |
| `id`                       | `uuid`            | PK                                                                           |
| `workspace_id`             | `uuid`            | not null, FK → `workspaces` CASCADE                                          |
| `owner_id`                 | `uuid`            | not null, FK → `auth.users` CASCADE                                          |
| `kind`                     | `text`            | not null, CHECK in (`lesson`, `quiz`, `worksheet`, `link`, `file`)           |
| `title`                    | `text`            | not null, trimmed 1–200                                                      |
| `url`                      | `text`            | nullable, max 2000                                                           |
| `lesson_id`                | `uuid`            | nullable, FK → `lessons` CASCADE                                             |
| `quiz_id`                  | `uuid`            | nullable, FK → `quizzes` CASCADE                                             |
| `attachment_id`            | `uuid`            | nullable — **no foreign key**, see note below                                |
| `subject_id`               | `uuid`            | nullable, FK → `subjects` SET NULL                                           |
| `grade`                    | `text`            | not null, default `''`, max 20                                               |
| `language`                 | `output_language` | not null, default `'en'`                                                     |
| `notes`                    | `text`            | not null, default `''`, max 5000                                             |
| `created_at`, `updated_at` | `timestamptz`     | not null, default `now()`                                                    |
| `deleted_at`               | `timestamptz`     | nullable — null means live; set means in the trash, purged 7 days later (§9) |

`attachment_id` is declared as a plain `uuid` with no `references attachments (id)`.
`resources` is created before `attachments` in the same migration, so a forward
reference would not resolve; the constraint is not added later either. A `resources`
row of kind `file` can therefore point at an attachment id that no longer exists.

#### `resource_shares`

A row here is the only way another teacher sees someone's work.

| Column         | Type          | Notes                               |
| -------------- | ------------- | ----------------------------------- |
| `id`           | `uuid`        | PK                                  |
| `workspace_id` | `uuid`        | not null, FK → `workspaces` CASCADE |
| `resource_id`  | `uuid`        | not null, FK → `resources` CASCADE  |
| `shared_by`    | `uuid`        | not null, FK → `auth.users` CASCADE |
| `shared_at`    | `timestamptz` | not null, default `now()`           |

#### `attachments`

Metadata for objects in the private Storage bucket.

| Column          | Type          | Notes                                                                           |
| --------------- | ------------- | ------------------------------------------------------------------------------- |
| `id`            | `uuid`        | PK (the Worker supplies it explicitly so the storage key is a uuid it minted)   |
| `workspace_id`  | `uuid`        | not null, FK → `workspaces` CASCADE                                             |
| `owner_id`      | `uuid`        | not null, FK → `auth.users` CASCADE                                             |
| `lesson_id`     | `uuid`        | nullable, FK → `lessons` CASCADE                                                |
| `storage_path`  | `text`        | not null, CHECK `~ '^[0-9a-f-]{36}/[0-9a-f-]{36}/[0-9a-f-]{36}$'`               |
| `content_type`  | `text`        | not null, CHECK in (`application/pdf`, `image/png`, `image/jpeg`, `image/webp`) |
| `size_bytes`    | `integer`     | not null, 1–5 242 880                                                           |
| `original_name` | `text`        | not null, default `''`, max 255 — display only, never used to build a path      |
| `created_at`    | `timestamptz` | not null, default `now()`                                                       |

The path is `<workspace_id>/<owner_id>/<attachment_id>`, all three generated
server-side in [worker/routes/resources.ts](../worker/routes/resources.ts), so a
user-supplied filename never enters a path and there is nothing to traverse. The table
comment points at `worker/routes/attachments.ts`, a file that does not exist; the
handlers live in `worker/routes/resources.ts`.

### 4.5 Operations — [0005_operations.sql](../supabase/migrations/0005_operations.sql)

#### `ai_usage`

One row per accepted AI call. **This table is the quota counter** — there is no separate
counter that could drift from it.

| Column                          | Type          | Notes                                                                                                                         |
| ------------------------------- | ------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `id`                            | `uuid`        | PK                                                                                                                            |
| `workspace_id`                  | `uuid`        | not null, FK → `workspaces` CASCADE                                                                                           |
| `user_id`                       | `uuid`        | not null, FK → `auth.users` CASCADE                                                                                           |
| `used_on`                       | `date`        | not null — the **school's local date**, computed server-side, so quotas reset on the school's day rather than at UTC midnight |
| `mode`                          | `text`        | not null, max 32                                                                                                              |
| `model`                         | `text`        | not null, max 64                                                                                                              |
| `status`                        | `text`        | not null, CHECK in (`ok`, `invalid_output`, `timeout`, `error`)                                                               |
| `latency_ms`                    | `integer`     | nullable, 0–600 000                                                                                                           |
| `input_tokens`, `output_tokens` | `integer`     | nullable, `>= 0`                                                                                                              |
| `created_at`                    | `timestamptz` | not null, default `now()`                                                                                                     |

Counts only: no prompt, no lesson text, no personal data.

#### `ai_requests`

Idempotency. A retry or a double-submitted form reuses the stored response instead of
spending another unit of quota.

| Column            | Type          | Notes                                                                   |
| ----------------- | ------------- | ----------------------------------------------------------------------- |
| `id`              | `uuid`        | PK                                                                      |
| `workspace_id`    | `uuid`        | not null, FK → `workspaces` CASCADE                                     |
| `user_id`         | `uuid`        | not null, FK → `auth.users` CASCADE                                     |
| `idempotency_key` | `text`        | not null, length 8–128                                                  |
| `request_hash`    | `text`        | not null, CHECK `~ '^[0-9a-f]{64}$'` — SHA-256 of the canonical request |
| `status`          | `text`        | not null, default `'pending'`, CHECK in (`pending`, `ok`, `failed`)     |
| `response`        | `jsonb`       | nullable — the validated draft, for replay                              |
| `created_at`      | `timestamptz` | not null, default `now()`                                               |
| `completed_at`    | `timestamptz` | nullable                                                                |
| `expires_at`      | `timestamptz` | not null, default `now() + interval '24 hours'`                         |

Same key, same hash, `status = 'ok'` → replay. Same key, different hash → refused
(`key_reused`), because returning the wrong answer would be worse. Same key,
`status = 'pending'` → `in_flight`. Same key, `status = 'failed'` → the row is deleted
and the request is re-reserved.

#### `audit_events`

Actor, action, target and time for every privileged change.

| Column         | Type          | Notes                                                                                    |
| -------------- | ------------- | ---------------------------------------------------------------------------------------- |
| `id`           | `bigint`      | PK, `generated always as identity` — the only non-uuid key                               |
| `workspace_id` | `uuid`        | not null, FK → `workspaces` CASCADE                                                      |
| `actor_id`     | `uuid`        | nullable, FK → `auth.users` `ON DELETE SET NULL` — null only for a system action         |
| `action`       | `text`        | not null, length 1–64                                                                    |
| `target_type`  | `text`        | not null, max 40                                                                         |
| `target_id`    | `text`        | nullable, max 128 — `text`, not `uuid`, because a target may be a date or a setting name |
| `outcome`      | `text`        | not null, default `'ok'`, CHECK in (`ok`, `denied`, `failed`)                            |
| `metadata`     | `jsonb`       | not null, default `'{}'`, must be an object                                              |
| `created_at`   | `timestamptz` | not null, default `now()`                                                                |

#### `push_subscriptions`

| Column                     | Type          | Notes                                                         |
| -------------------------- | ------------- | ------------------------------------------------------------- |
| `id`                       | `uuid`        | PK                                                            |
| `workspace_id`             | `uuid`        | not null, FK → `workspaces` CASCADE                           |
| `user_id`                  | `uuid`        | not null, FK → `auth.users` CASCADE                           |
| `endpoint`                 | `text`        | not null, length 1–1000                                       |
| `p256dh`                   | `text`        | not null, max 200                                             |
| `auth`                     | `text`        | not null, max 100                                             |
| `reminder_time`            | `time`        | not null, default `'07:00'` — local to the workspace timezone |
| `enabled`                  | `boolean`     | not null, default `true`                                      |
| `failure_count`            | `integer`     | not null, default 0, `>= 0`                                   |
| `last_success_at`          | `timestamptz` | nullable                                                      |
| `created_at`, `updated_at` | `timestamptz` | not null, default `now()`                                     |

#### `reminder_runs`

Dedupe for the 15-minute cron.

| Column            | Type          | Notes                                            |
| ----------------- | ------------- | ------------------------------------------------ |
| `id`              | `uuid`        | PK                                               |
| `workspace_id`    | `uuid`        | not null, FK → `workspaces` CASCADE              |
| `subscription_id` | `uuid`        | not null, FK → `push_subscriptions` CASCADE      |
| `run_date`        | `date`        | not null                                         |
| `status`          | `text`        | not null, CHECK in (`sent`, `failed`, `skipped`) |
| `detail`          | `text`        | nullable, max 200                                |
| `created_at`      | `timestamptz` | not null, default `now()`                        |

The row is inserted optimistically as `'sent'` by `app_claim_reminders` and updated to
`'failed'` by `app_record_push_results` if the send fails. Nothing
writes `'skipped'`; skips are counted in the log line only.

#### `import_previews`

Staging between preview and commit.

| Column         | Type          | Notes                                                                          |
| -------------- | ------------- | ------------------------------------------------------------------------------ |
| `id`           | `uuid`        | PK                                                                             |
| `workspace_id` | `uuid`        | not null, FK → `workspaces` CASCADE                                            |
| `owner_id`     | `uuid`        | not null, FK → `auth.users` CASCADE                                            |
| `kind`         | `text`        | not null, CHECK in (`timetable`, `topics`)                                     |
| `rows`         | `jsonb`       | not null, must be an array; bounded by `LIMITS.importRows` in application code |
| `created_at`   | `timestamptz` | not null, default `now()`                                                      |
| `expires_at`   | `timestamptz` | not null, default `now() + interval '1 hour'`                                  |

`kind = 'topics'` is permitted by the constraint but no endpoint produces it; only
timetable previews exist in [worker/routes/imports.ts](../worker/routes/imports.ts).

#### `rate_limits`

A fixed-window counter.

| Column         | Type          | Notes                                              |
| -------------- | ------------- | -------------------------------------------------- |
| `bucket`       | `text`        | not null, max 160 — `<name>:<subject>`             |
| `window_start` | `timestamptz` | not null — the floor of `now()` to the window size |
| `count`        | `integer`     | not null, default 0, `>= 0`                        |

Primary key `(bucket, window_start)`. No `id`, no `created_at`. Postgres was chosen over
KV because it is already a dependency and the increment is transactional — see
[ADR-010](adr/ADR-010-postgres-rate-limiting.md).

### 4.6 Not created by the migrations

`schema_migrations (name text primary key, checksum text not null, applied_at
timestamptz not null default now())` is created by
[scripts/db-migrate.mjs](../scripts/db-migrate.mjs) itself, not by any migration file.

---

## 5. Relationships

```
auth.users ─1:1─ profiles
     │
     └─1:N─ memberships ─N:1─ workspaces
                                  │
  workspaces ─1:N─► every application table except quiz_question_results
                                  │
  subjects ◄─RESTRICT─ classes, syllabus_topics, schedule_slots, extra_periods,
           │                     lessons, quizzes, class_logs
           ├─SET NULL─ syllabus_topics?, resources?, period_exceptions.replacement
           └─(shared catalogue when owner_id is null)

  classes ─CASCADE─► schedule_slots, extra_periods, quiz_results, class_logs
          ─SET NULL─► syllabus_topics, lessons, quizzes, tasks

  terms ─SET NULL─► syllabus_topics, lessons, quizzes, quiz_results, class_logs

  syllabus_topics ─SET NULL─► lessons, quizzes, class_logs
                  ─CASCADE──► carry_forwards

  schedule_slots ─CASCADE─► period_exceptions

  lessons ─SET NULL─► quizzes, class_logs, tasks
          ─CASCADE──► resources, attachments

  quizzes ─CASCADE─► quiz_results, resources
  quiz_results ─CASCADE─► quiz_question_results

  resources ─CASCADE─► resource_shares        (at most one share per resource)
  resources.attachment_id ──╳── attachments   (no FK declared)

  push_subscriptions ─CASCADE─► reminder_runs
```

Delete semantics, stated deliberately:

- **`ON DELETE RESTRICT` on every `subject_id`** that represents taught content. A
  subject in use cannot be deleted; it is archived instead. This is what keeps historical
  lessons, logs and reports meaningful.
- **`ON DELETE SET NULL`** wherever the link is contextual rather than essential — a
  lesson survives its class being removed, with `class_id` becoming null.
- **`ON DELETE CASCADE`** wherever the child has no meaning without the parent:
  everything under `workspaces`, exceptions under a slot, question results under a
  result, shares under a resource, reminder runs under a subscription.
- **`auth.users` deletion cascades** to `profiles`, `memberships` and every `owner_id` /
  `user_id` column, so removing an account removes that teacher's rows. `audit_events.actor_id`
  is `SET NULL` instead, so the trail survives the account.

---

## 6. Constraints

### 6.1 Unique keys

| Table                   | Constraint                                                                                                                                                                                                                                                                                                              | What it guarantees                                                                                                                                                                                                                                                |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `memberships`           | `memberships_unique_user (workspace_id, user_id)`                                                                                                                                                                                                                                                                       | a person belongs to a workspace once                                                                                                                                                                                                                              |
| `memberships`           | `memberships_unique_invite (workspace_id, invited_email)`                                                                                                                                                                                                                                                               | one outstanding invitation per address                                                                                                                                                                                                                            |
| `subjects`              | `subjects_code_unique (workspace_id, code)`                                                                                                                                                                                                                                                                             | a subject code is unique per school                                                                                                                                                                                                                               |
| `classes`               | `classes_unique (workspace_id, owner_id, subject_id, grade, section)`                                                                                                                                                                                                                                                   | one teacher does not keep two identical class rows; makes the import idempotent                                                                                                                                                                                   |
| `terms`                 | `terms_unique (workspace_id, name)`                                                                                                                                                                                                                                                                                     | term names do not collide                                                                                                                                                                                                                                         |
| `syllabus_topics`       | `syllabus_topics_identity_idx` — a **partial unique index** on `(workspace_id, owner_id, subject_id, coalesce(class_id, …), lower(trim(unit)), lower(trim(title))) where deleted_at is null` ([0021](../supabase/migrations/0021_topic_identity.sql), predicate added by [0030](../supabase/migrations/0030_trash.sql)) | re-importing a syllabus does not duplicate a topic. The predicate is what stops a **trashed** topic counting as already present — without it the importer reports the row as a duplicate and silently skips the very topic the teacher is re-importing to recover |
| `schedule_slots`        | `slots_no_duplicate (workspace_id, owner_id, weekday, start_time, class_id)`                                                                                                                                                                                                                                            | one teacher cannot be in two places at the same moment on the same weekday; re-running an import writes nothing                                                                                                                                                   |
| `period_exceptions`     | `exceptions_unique (slot_id, original_date)`                                                                                                                                                                                                                                                                            | one slot has at most one exception per date; a repeated submission is a `409`, not a stacked exception                                                                                                                                                            |
| `calendar_days`         | `calendar_days_unique (workspace_id, date)`                                                                                                                                                                                                                                                                             | one calendar entry per date                                                                                                                                                                                                                                       |
| `extra_periods`         | `extra_unique (workspace_id, owner_id, date, start_time, class_id)`                                                                                                                                                                                                                                                     | no duplicate one-off period                                                                                                                                                                                                                                       |
| `carry_forwards`        | `carry_forward_unique (topic_id, from_period_date)`                                                                                                                                                                                                                                                                     | carrying the same topic from the same date twice is the same action                                                                                                                                                                                               |
| `lessons`               | `lessons_period_unique` — a **partial unique index** on `(workspace_id, owner_id, period_key) where period_key is not null and deleted_at is null` (the `deleted_at` half added by [0030](../supabase/migrations/0030_trash.sql))                                                                                       | one lesson per period per teacher, while still allowing many unattached lessons. Without `deleted_at is null` a trashed lesson keeps its period slot and blocks its own replacement with "That already exists." — about a lesson the teacher can no longer see    |
| `quiz_results`          | `quiz_results_unique (quiz_id, class_id, taken_on)`                                                                                                                                                                                                                                                                     | one result per quiz, class and date                                                                                                                                                                                                                               |
| `quiz_question_results` | `question_results_unique (result_id, question_id)`                                                                                                                                                                                                                                                                      | one aggregate per question per result                                                                                                                                                                                                                             |
| `resource_shares`       | `resource_shares_unique (resource_id)`                                                                                                                                                                                                                                                                                  | a resource is shared at most once; unsharing and re-sharing is a delete and an insert                                                                                                                                                                             |
| `attachments`           | `attachments_path_unique (storage_path)`                                                                                                                                                                                                                                                                                | one metadata row per stored object                                                                                                                                                                                                                                |
| `ai_requests`           | `ai_requests_unique (workspace_id, user_id, idempotency_key)`                                                                                                                                                                                                                                                           | the idempotency guarantee itself                                                                                                                                                                                                                                  |
| `push_subscriptions`    | `push_subscriptions_unique (endpoint)`                                                                                                                                                                                                                                                                                  | re-subscribing the same browser updates the row rather than duplicating it                                                                                                                                                                                        |
| `reminder_runs`         | `reminder_runs_unique (subscription_id, run_date)`                                                                                                                                                                                                                                                                      | one reminder per subscription per day, however many cron runs overlap                                                                                                                                                                                             |
| `rate_limits`           | primary key `(bucket, window_start)`                                                                                                                                                                                                                                                                                    | one counter row per bucket per window                                                                                                                                                                                                                             |

### 6.2 CHECK constraints

Length and format checks are listed with each column above. The following encode
**business rules**, and are the reason a malformed row cannot exist even if a handler
were wrong:

**`memberships`**

- `memberships_identified` — `user_id is not null or invited_email is not null`. A row
  is either an outstanding invitation or a claimed membership, never neither.
- `memberships_active_has_user` — `status <> 'active' or user_id is not null`. An active
  membership must belong to a real user.
- `invited_email is null or invited_email = lower(invited_email)` — addresses are stored
  lower-cased, so the unique invite key cannot be defeated by capitalisation.

**`subjects`**

- `subjects_visibility_owner` —
  `(visibility = 'shared' and owner_id is null) or (visibility = 'private' and owner_id is not null)`.
  A shared catalogue entry has no owner; a private subject must have one. The RLS policy
  relies on this pairing, so it is enforced by the database rather than by code.

**`terms`**

- `terms_order` — `start_date <= end_date`.

**`syllabus_topics`**

- `topics_objectives_array` — `jsonb_typeof(objectives) = 'array'`.
- `topics_objectives_bounded` — `jsonb_array_length(objectives) <= 10`.

**`schedule_slots`**

- `slots_time_order` — `start_time < end_time`.
- `slots_active_order` — `active_from is null or active_until is null or active_from <= active_until`.

**`period_exceptions`** — four constraints that make each `kind` internally coherent:

- `exceptions_moved_target` — `kind <> 'moved' or moved_to_date is not null`. A moved
  period must say where it went.
- `exceptions_moved_times` — if both move times are present, start must precede end.
- `exceptions_replacement` — `kind <> 'replaced' or replacement_subject_id is not null`.
- `exceptions_cancel_clean` —
  `kind <> 'cancelled' or (moved_to_date is null and replacement_subject_id is null)`. A
  cancellation carries no destination.

**`extra_periods`**

- `extra_time_order` — `start_time < end_time`.

**`carry_forwards`**

- `carry_forward_order` — `from_period_date <= to_period_date`.
- `reason in ('not_covered','ran_out_of_time','class_cancelled','needs_revision')`.

**`lessons`** — four constraints, three of which guard the JSON document:

- `lessons_body_object` — `jsonb_typeof(body) = 'object'`.
- `lessons_body_sections` — `jsonb_typeof(body -> 'sections') = 'object'`. This is what
  makes the section-keyed shape a database invariant and not just a convention.
- `lessons_body_version` — `(body ->> 'version') = '1'`. A future document version
  requires a migration, which is the point.
- `lessons_period_pair` — `period_key is null or period_date is not null`. A
  period-attached lesson needs the date too, or Today cannot place it.

**`quizzes`**

- `quizzes_body_object`, `quizzes_body_version` as above, plus
  `quizzes_body_questions` — `jsonb_typeof(body -> 'questions') = 'array'`.

**`quiz_results`**

- `present_count between 0 and 500`, `average_percent between 0 and 100`.

**`tasks`**

- `tasks_completed_pair` —
  `(completed and completed_at is not null) or (not completed and completed_at is null)`.
  The flag and the timestamp cannot disagree. `PATCH /api/tasks/:id` sets both together
  rather than relying on the caller.
- `category in (...)` — the six task categories.

**`quotes`**

- `quotes_has_text` — `length(trim(text_en)) > 0 or length(trim(text_te)) > 0`. A quote
  in at least one language.

**`resources`**

- `resources_target` — the kind and its target must match:
  `lesson` or `worksheet` requires `lesson_id`; `quiz` requires `quiz_id`; `link`
  requires `url`; `file` requires `attachment_id`. A `resources` row that points at
  nothing cannot be stored.
- `kind in ('lesson','quiz','worksheet','link','file')` — the closed list that makes
  sharing a class log or a result unrepresentable.

**`attachments`**

- `storage_path ~ '^[0-9a-f-]{36}/[0-9a-f-]{36}/[0-9a-f-]{36}$'` — three uuid segments
  and nothing else. A path containing `..`, a filename or an extra segment is rejected
  by the database.
- `content_type in ('application/pdf','image/png','image/jpeg','image/webp')`.
- `size_bytes between 1 and 5242880`.

**`ai_usage`** / **`ai_requests`** / **`audit_events`** / **`reminder_runs`** /
**`import_previews`** / **`rate_limits`**

- Status and kind enumerations as listed with each table; `request_hash ~
'^[0-9a-f]{64}$'`; `idempotency_key` length 8–128; `audit_metadata_object` and
  `import_rows_array` constrain the `jsonb` type; `count >= 0`;
  `failure_count >= 0`; `latency_ms between 0 and 600000`; token counts `>= 0`.

---

## 7. Indexes

Every index below exists in the migrations. The reason given is the query it serves.

### Core

| Index                                                                           | Serves                                                                |
| ------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| `memberships_user_idx (user_id) where user_id is not null`                      | `loadMembership` — the lookup on **every** authenticated request      |
| `memberships_workspace_idx (workspace_id, status)`                              | the admin roster, and the active-member set the reminder sweep builds |
| `memberships_invite_idx (lower(invited_email)) where invited_email is not null` | `app_handle_new_user` claiming an outstanding invitation by address   |

### Curriculum

| Index                                                                             | Serves                                                                                               |
| --------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `subjects_workspace_idx (workspace_id) where not archived`                        | `GET /api/subjects`, which excludes archived rows by default; partial, so archived rows cost nothing |
| `subjects_owner_idx (owner_id) where owner_id is not null`                        | the RLS predicate `owner_id = auth.uid()` for private subjects                                       |
| `classes_owner_idx (workspace_id, owner_id) where not archived`                   | `GET /api/classes`, which always filters `archived = false`                                          |
| `classes_subject_idx (subject_id)`                                                | the subject filter, and the `RESTRICT` check on subject delete                                       |
| `terms_range_idx (workspace_id, start_date, end_date)`                            | finding the term containing a date                                                                   |
| `topics_owner_idx (workspace_id, owner_id)`                                       | the base topic list and the weekly review's 500-row read                                             |
| `topics_subject_idx (subject_id, sequence)`                                       | the syllabus view, which orders by `sequence` within a subject                                       |
| `topics_class_idx (class_id) where class_id is not null`                          | the `classId` filter on `GET /api/topics`                                                            |
| `topics_status_idx (workspace_id, owner_id, status)`                              | coverage counting, which groups on `status`                                                          |
| `syllabus_topics_trashed_idx (owner_id, deleted_at) where deleted_at is not null` | `app_trash_list` and `app_trash_due` ([0030](../supabase/migrations/0030_trash.sql))                 |

### Schedule

| Index                                                                                          | Serves                                                                                   |
| ---------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `slots_owner_day_idx (workspace_id, owner_id, weekday, start_time)`                            | `loadTeachingDays`, and the ordering `GET /api/slots` asks for                           |
| `slots_class_idx (class_id)`                                                                   | the cascade from a class delete, and the import's duplicate check                        |
| `exceptions_date_idx (workspace_id, owner_id, original_date)`                                  | the `original_date` window `loadTeachingDays` queries                                    |
| `exceptions_moved_idx (workspace_id, owner_id, moved_to_date) where moved_to_date is not null` | finding periods moved **onto** a date; partial because most exceptions are cancellations |
| `calendar_days_idx (workspace_id, date)`                                                       | the date-range read, and the sweep's single-date holiday check                           |
| `extra_periods_date_idx (workspace_id, owner_id, date)`                                        | the date-range read in `loadTeachingDays`                                                |
| `carry_forwards_open_idx (workspace_id, owner_id, to_period_date) where resolved_at is null`   | `GET /api/carry-forward` and the weekly review, both of which read only open rows        |

### Content

| Index                                                                                    | Serves                                                                                                                                                                                                  |
| ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `lessons_owner_idx (workspace_id, owner_id, updated_at desc)`                            | `GET /api/lessons`, which orders `updated_at.desc`; the descending column matches the sort so no extra sort is needed                                                                                   |
| `lessons_period_idx (workspace_id, owner_id, period_date) where period_date is not null` | the lesson lookup inside `loadTeachingDays`                                                                                                                                                             |
| `lessons_subject_idx (subject_id)`                                                       | the subject filter and the `RESTRICT` check                                                                                                                                                             |
| `lessons_topic_idx (topic_id) where topic_id is not null`                                | joining a lesson to its topic for the review                                                                                                                                                            |
| `lessons_period_unique` (unique, partial)                                                | both the one-lesson-per-period rule and the `period_key` lookup, for live rows only (§6.1)                                                                                                              |
| `quizzes_owner_idx (workspace_id, owner_id, updated_at desc)`                            | `GET /api/quizzes` ordering                                                                                                                                                                             |
| `quizzes_subject_idx (subject_id)`                                                       | subject filter                                                                                                                                                                                          |
| `quizzes_lesson_idx (lesson_id) where lesson_id is not null`                             | finding the quiz attached to a lesson                                                                                                                                                                   |
| `quiz_results_owner_idx (workspace_id, owner_id, taken_on desc)`                         | `GET /api/quiz-results` ordering and the review's date window                                                                                                                                           |
| `quiz_results_class_idx (class_id, taken_on desc)`                                       | per-class result history                                                                                                                                                                                |
| `class_logs_owner_idx (workspace_id, owner_id, taught_on desc)`                          | `GET /api/class-logs` ordering                                                                                                                                                                          |
| `class_logs_class_idx (class_id, taught_on desc)`                                        | per-class log history                                                                                                                                                                                   |
| `class_logs_topic_idx (topic_id) where topic_id is not null`                             | grouping recurring mistakes by topic in the review                                                                                                                                                      |
| `tasks_owner_idx (workspace_id, owner_id, completed, due_date)`                          | the exact order `GET /api/tasks` requests (`completed.asc,due_date.asc`) and the due-task read on Today                                                                                                 |
| `quotes_active_idx (workspace_id) where active`                                          | the board-quote read, which always filters `active = true`                                                                                                                                              |
| `resources_owner_idx (workspace_id, owner_id, updated_at desc)`                          | the library listing                                                                                                                                                                                     |
| `resources_subject_idx (subject_id) where subject_id is not null`                        | the subject filter on the library                                                                                                                                                                       |
| `resource_shares_ws_idx (workspace_id)`                                                  | the shared-id set the library listing builds, and the `EXISTS` sub-query in three RLS policies                                                                                                          |
| `attachments_owner_idx (workspace_id, owner_id)`                                         | the per-owner quota count before issuing an upload URL                                                                                                                                                  |
| `attachments_lesson_idx (lesson_id) where lesson_id is not null`                         | a lesson's attachments; the purge's storage-path lookup; and the upload-quota count, which uses it to exclude files whose lesson is in the trash                                                        |
| `lessons_trashed_idx (owner_id, deleted_at) where deleted_at is not null`                | `app_trash_list` and `app_trash_due`. Partial on the **rare** side on purpose: every ordinary query now wants `deleted_at is null` and the trash wants the opposite, so neither path pays for the other |
| `quizzes_trashed_idx (owner_id, deleted_at) where deleted_at is not null`                | the same, for quizzes                                                                                                                                                                                   |
| `resources_trashed_idx (owner_id, deleted_at) where deleted_at is not null`              | the same, for library entries                                                                                                                                                                           |

### Operations

| Index                                                               | Serves                                                                                                                   |
| ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `ai_usage_teacher_day_idx (workspace_id, user_id, used_on)`         | the per-teacher count inside `app_ai_reserve`, on the hot path of every AI call                                          |
| `ai_usage_workspace_day_idx (workspace_id, used_on)`                | the per-workspace count in the same function, and `GET /api/admin/usage`                                                 |
| `ai_requests_expiry_idx (expires_at)`                               | the `delete … where expires_at < now()` in `app_prune_ephemeral`                                                         |
| `audit_events_ws_idx (workspace_id, created_at desc)`               | `GET /api/admin/audit`, which orders `created_at.desc`                                                                   |
| `audit_events_actor_idx (actor_id, created_at desc)`                | tracing one actor during an incident                                                                                     |
| `audit_events_action_idx (workspace_id, action, created_at desc)`   | filtering the trail by action                                                                                            |
| `push_subscriptions_user_idx (workspace_id, user_id) where enabled` | the sweep's per-workspace enabled-subscription read, and `GET /api/push/status`                                          |
| `reminder_runs_date_idx (workspace_id, run_date desc)`              | recent reminder history                                                                                                  |
| `import_previews_expiry_idx (expires_at)`                           | the prune delete                                                                                                         |
| `rate_limits_window_idx (window_start)`                             | the `delete … where window_start < now() - interval '2 hours'` in the prune; the primary key serves the increment itself |

---

## 8. Data validation: two layers, on purpose

Both layers exist and neither substitutes for the other.

### Zod, in the Worker

[shared/api.ts](../shared/api.ts) holds a schema for every mutating endpoint and for
the two query shapes. Every schema is `.strict()`, which is the mass-assignment guard:
an unknown key fails the whole request rather than being ignored, so a client cannot
smuggle `role`, `workspace_id` or `owner_id` into an update by adding a field.
Ownership-bearing fields are **absent** from every write schema, so there is nothing to
send.

Zod also validates things the database cannot express cleanly:

- **Cross-field rules** via `.refine()`: `startDate <= endDate`,
  `startTime < endTime`, `from <= to`, a `moved` exception needing `movedToDate`, a
  `replaced` exception needing `replacementSubjectId`.
- **Stored document shape.** `LessonBodySchema` ([shared/lesson.ts](../shared/lesson.ts))
  and `QuizBodySchema` ([shared/quiz.ts](../shared/quiz.ts)) validate the whole `jsonb`
  document — eight permitted section kinds, bilingual bodies, at most 30 items and 6
  diagrams per section, origin in `ai`/`teacher`/`ai_edited`, at most 50 questions. The
  same schemas re-parse a **stored** body before it is projected
  (`LessonBodySchema.parse(row.body)` in
  [worker/routes/lessons.ts](../worker/routes/lessons.ts)), so a row that predates a
  schema change fails loudly rather than rendering wrongly.
- **Diagram arithmetic.** `DiagramSchema` bounds every number;
  `checkDiagramConsistency` ([shared/diagram.ts](../shared/diagram.ts)) then re-derives
  the claims — `groups × perGroup === total`, `rows × columns === product`, marks inside
  the number line, `shaded <= parts`, comparison row widths — and parses any equation in
  the caption to check it against the diagram's own figures. SQL could not do this.
- **Semantic validators.** `validateQuizForApproval` and `validateQuizResult` in
  [shared/quiz.ts](../shared/quiz.ts) return lists of human-readable problems rather
  than throwing, so a draft with one bad question is still editable. The result
  validator is what prevents a report showing "30 of 25 correct".
- **Query bounds.** `ListQuerySchema` caps `limit` at `LIMITS.pageSize` and coerces
  strings to numbers; `requireUuid` in [worker/http.ts](../worker/http.ts) rejects a
  malformed path parameter before any database call.

### Postgres

The database re-states the same bounds and adds the ones only it can enforce. Every
length, range and format check in §4 and §6 is a second, independent assertion: a row
written by a migration, a seed function, the restore script or direct SQL is checked too.
What is **only** in the database:

- tenancy and ownership (RLS),
- uniqueness and referential integrity,
- the `jsonb` type and `version` guards on `lessons` and `quizzes`,
- the `tasks` completed/`completed_at` pairing and the `subjects`
  visibility/`owner_id` pairing,
- atomicity for the rate limiter, quota reservation and reminder claiming,
- `version` increments (`app_bump_version`) and `updated_at` maintenance
  (`app_touch_updated_at`), neither of which the application can forget.

A third layer exists in the client, but it only mirrors `LIMITS` from
[shared/constants.ts](../shared/constants.ts) to give earlier feedback; nothing depends
on it.

---

## 9. Soft delete

Soft delete is **not** uniform; it is used where history must survive and nowhere else.

**Archive flags.** Two tables have `archived boolean not null default false`:

- `subjects` — `PATCH /api/subjects/:id` sets `archived`. Archiving retains every
  historical lesson, result and report that references the subject. The
  `ON DELETE RESTRICT` on every `subject_id` is the other half of this: a subject in use
  cannot be hard-deleted at all.
- `classes` — `DELETE /api/classes/:id` does **not** delete. It issues
  `update classes set archived = true` and returns `204`
  ([worker/routes/curriculum.ts](../worker/routes/curriculum.ts)). Historical lessons,
  logs and reports reference the class.

Both have partial indexes (`where not archived`) so the common query ignores archived
rows at no cost. `subjects` also has an RLS **delete** policy, so a teacher's own private
subject can still be hard-deleted through PostgREST — but no endpoint does so.

**Status as a lifecycle, not a delete.** `content_status` (`draft`/`approved`/`archived`)
on `lessons` and `quizzes` is editorial state. Setting `status = 'archived'` through
`PATCH` hides material from the default listing; it is not a delete, and the row keeps
its `version`.

`memberships.status = 'suspended'` is likewise reversible: it keeps the row and the
audit trail, and takes effect immediately because every RLS policy re-evaluates
`app_is_active_member`.

**A 7-day trash.** `deleted_at timestamptz`, nullable, null meaning live, exists on
exactly four tables — `lessons`, `quizzes`, `syllabus_topics` and `resources`
([0030_trash.sql](../supabase/migrations/0030_trash.sql), retention changed to 7 days by
[0031_trash_retention_seven_days.sql](../supabase/migrations/0031_trash_retention_seven_days.sql)).
`DELETE /api/lessons/:id`, `/api/quizzes/:id`, `/api/topics/:id` and `/api/resources/:id`
set it instead of removing the row. The row stays, invisible, for 7 days —
`app_trash_retention_days()`, one number in one place, fixed for every workspace and not
a Super Admin setting — and the 15-minute cron then purges it for good. A teacher may
restore an item or empty the trash early (§12.8, and `GET /api/trash` in
[docs/API.md](API.md)).

`classes` and `subjects` are deliberately **not** part of this. They already archive
reversibly, and two recovery systems for one idea is how a teacher ends up looking in the
wrong place. Tasks, timetable slots and holidays are out for a different reason: they take
seconds to recreate, and a trash full of them is a trash nobody reads.

A quiz that has recorded `quiz_results` **cannot be trashed at all.** Results are their
own rows with their own policy, and they feed the weekly review, the term report's
weighted average and the CSV export; hiding the quiz would leave a figure in the school's
record of the term with a blank name against it. The refusal lives in
[worker/routes/quizzes.ts](../worker/routes/quizzes.ts) and points at `archived`, which
does what the teacher wanted anyway. Same reasoning as `classes`: where a downstream
record exists, archiving is right and deleting is not.

**"Invisible" is enforced in the SELECT policies, not in the handlers.** This is the
decision the whole feature rests on. The `archived` flag above is filtered in the route —
three hand-written copies of `['archived','eq',false]` — and that pattern has already
failed twice here. A trash has around thirty readers across the Worker, so the predicate
goes where no query written next year can forget it: CLAUDE.md rule 1 and
[ADR-002](adr/ADR-002-rls-as-enforcement.md) applied rather than quoted.

What 0030 amends, all of it keeping its `app_is_active_member(workspace_id)` clause:

| Policy                                                                                           | Change                                                                                                                                                                                         |
| ------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `lessons_select_own`, `quizzes_select_own`, `syllabus_topics_select_own`, `resources_select_own` | `and deleted_at is null`. A trashed row is invisible to its own owner, which is why reading the trash needs a function.                                                                        |
| `lessons_update_own`, `quizzes_update_own`, `syllabus_topics_update_own`, `resources_update_own` | `and deleted_at is null` in `USING`, so a row nobody can see cannot be quietly edited through a direct PostgREST call. `WITH CHECK` is untouched — `resources` keeps its 0009 ownership tests. |
| `lessons_select_super_admin`, `syllabus_topics_select_super_admin`                               | narrowed the same way. The Owner's widened read (0028) was about running the school, not about looking through a teacher's bin.                                                                |
| `resources_select_shared`                                                                        | narrowed. A hard delete cascaded `resources` → `resource_shares` and revoked a colleague's access; a soft delete fires **neither** cascade, so without this a trashed entry stays shared.      |
| `app_shared_lesson`, `app_shared_quiz`                                                           | not policies but `security definer` functions that read past RLS by design (§12.6). Both now require the content row **and** the joined `resources` row to be live — CLAUDE.md rule 3.         |
| the DELETE policies                                                                              | untouched. The purge runs as the service role, and a teacher emptying their trash goes through `app_empty_trash`.                                                                              |

**Four consequences, each worth knowing before writing a query here:**

1. **An ordinary UPDATE can neither set nor clear `deleted_at`.** When a table has a
   SELECT policy, PostgreSQL requires the NEW row to satisfy it too — so the instant a
   teacher sets `deleted_at` on her own lesson the new row fails her own SELECT policy and
   the statement is refused with `new row violates row-level security policy for table
"lessons"`. Clearing it fails from the other side, on the UPDATE policy's `USING`. Both
   directions therefore go through `security definer` functions, `app_trash_item` and
   `app_restore_item` (§12.8) — which is the better shape anyway: one audited path each,
   rather than any client that can write a column.
2. **Two unique indexes had to be rebuilt** with `where … deleted_at is null`, or the
   feature would have obstructed ordinary work: see `lessons_period_unique` and
   `syllabus_topics_identity_idx` in §6.1.
3. **The service role does not see the policy at all.** `viewAsClient` reads `lessons`
   and `syllabus_topics` through the service role, so those two reads are filtered by hand
   in [worker/routes/admin.ts](../worker/routes/admin.ts). Nothing in the database can do
   it for them.
4. **`attachments` has no `deleted_at` of its own.** The trash is on the lesson, so "is
   this file in the trash?" is a question about `attachments.lesson_id`. Trashed files do
   **not** count towards the 500-file upload allowance
   ([worker/routes/resources.ts](../worker/routes/resources.ts)); the consequence is that
   emptying the trash frees no quota, because the quota stopped counting those files when
   they were trashed.

**Hard delete everywhere else.** `DELETE /api/tasks/:id`, `/api/slots/:id`,
`/api/exceptions/:id`, `/api/attachments/:id`, `/api/push/subscribe`,
`/api/admin/invites/:id` and `DELETE /api/resources/:id/share` all remove rows
immediately. `import_previews` is deleted after a commit so a preview is single-use.
`ai_requests`, `import_previews`, old `rate_limits` and `reminder_runs` older than 90 days
are deleted by `app_prune_ephemeral`.

The trash is not a backup. It is a column in the same database, so if the project is lost
so is the trash; and it is not an undo for edits — a teacher who rewrites a lesson and
saves has no way back. Recovery from either is a restore from
[scripts/backup.mjs](../scripts/backup.mjs) output.

---

## 10. Auditing

`audit_events` is the administrative trail. Two properties are enforced in
[worker/audit.ts](../worker/audit.ts) rather than left to call sites:

1. **Writes go through the service role.** There is no RLS insert, update or delete
   policy on `audit_events`, and `audit_select_admin` grants `select` only to a Super
   Admin. An actor therefore cannot forge, amend or erase their own entry with a user
   token.
2. **`metadata` is filtered through an allowlist** of twelve keys: `from`, `to`,
   `status`, `role`, `field`, `count`, `reason`, `kind`, `code`, `sent`, `skipped`,
   `failed`. Anything else is dropped, strings are capped at 200 characters, and only
   primitives are kept. A caller that passes a lesson body or an email address gets it
   discarded, not stored.

`audit()` never throws. A failure is logged with `note: 'audit write failed'` and the
administrative action still succeeds, on the grounds that a missing audit line is better
than rolling back a legitimate change — but the gap is visible in the Worker's logs.

The `AuditAction` union in [worker/audit.ts](../worker/audit.ts) declares eighteen
actions. Which are actually written, and from where:

| Action                                                                                                                      | Written by                                                                                                                                                                                                                           |
| --------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `teacher.invite`                                                                                                            | `POST /api/admin/invites`, with `metadata.status` as `email_sent` or `email_unavailable` — never the address itself                                                                                                                  |
| `teacher.invite_revoke`                                                                                                     | `DELETE /api/admin/invites/:id`                                                                                                                                                                                                      |
| `teacher.suspend`, `teacher.reactivate`                                                                                     | `PATCH /api/admin/teachers/:id/status`, with `from`, `to` and `reason`                                                                                                                                                               |
| `school.settings_update`, `school.ai_limits_update`                                                                         | `PATCH /api/admin/settings`; the AI variant is chosen when either quota field is present. `metadata.field` lists the changed column names                                                                                            |
| `catalog.subject_create`                                                                                                    | `POST /api/subjects` when `visibility = 'shared'`                                                                                                                                                                                    |
| `catalog.term_update`                                                                                                       | `POST /api/terms`                                                                                                                                                                                                                    |
| `catalog.calendar_update`                                                                                                   | `POST /api/calendar`, with the date as `target_id`                                                                                                                                                                                   |
| `resource.share`, `resource.unshare`                                                                                        | `POST` / `DELETE /api/resources/:id/share`                                                                                                                                                                                           |
| `admin.bootstrap`                                                                                                           | [scripts/bootstrap-super-admin.mjs](../scripts/bootstrap-super-admin.mjs), by direct insert                                                                                                                                          |
| `catalog.subject_update`, `catalog.subject_archive`, `catalog.quote_update`, `teacher.role_change`, `system.reminder_sweep` | **declared but never written.** No endpoint changes a role or edits a quote; subject updates log to the Worker log (`code: 'subject.archive'`) rather than the audit table; the reminder sweep writes a log line, not an audit event |

---

## 11. Sensitive data

**What is stored.**

- _Identity_: email addresses live in `auth.users`, which Supabase owns.
  `memberships.invited_email` holds an address only while an invitation is outstanding —
  `app_handle_new_user` sets it to null when the invitation is claimed.
  `profiles.display_name` is teacher-supplied.
- _Teaching content_: lesson bodies, quiz bodies **including answer keys**, class logs
  and task notes. These are the most private rows in the system. `class_logs` and
  `quiz_results` have **no share policy at all**, so they are visible only to their
  owner.
- _Class-level results only_: `present_count`, `average_percent` and per-question
  counts. No student name, mark or identifier exists anywhere in the schema.
- _Push credentials_: `push_subscriptions.endpoint`, `p256dh` and `auth` are per-browser
  secrets, readable only by their owner under `push_select`. `GET /api/push/status`
  returns the owner their own `endpoint`, so a browser can find its row, but never
  `p256dh` or `auth`.
- _Private files_: the `attachments` bucket is private, with no public URL for any
  object. Downloads are 300-second signed URLs minted server-side for the owner only.
- _Secrets_: none. No API key, no password, no token and no VAPID private key is stored
  in any table. Worker secrets live in the Cloudflare environment.

**What is deliberately not stored.**

- No prompt text, lesson text or personal data in `ai_usage` — counts, statuses,
  latency and token totals only.
- No email body, secret or content in `audit_events.metadata`, enforced by the
  allowlist.
- No lesson title or class name in a push payload: `runReminderSweep` sends a fixed
  generic string, because a push payload is stored by the browser's push service and
  shown on a lock screen.
- No account identifier in the Worker logs. `actorRef` in
  [worker/log.ts](../worker/log.ts) emits a 10-hex-character SHA-256 prefix — enough to
  correlate two lines during an incident, not enough to be treated as an identifier. The
  logger uses a **field allowlist**, so a field a caller invents is dropped rather than
  emitted, and `exception()` records only the error's constructor name, never its message
  or stack.

---

## 12. Postgres functions

The `app_*` functions, grouped by the migration that creates them. Those marked
SECURITY DEFINER run with the privileges of
their owner rather than the caller, and every one of them pins
`search_path = public, pg_catalog` — without that, a caller able to create objects could
shadow `memberships` (or any other referenced table) in an earlier schema and defeat the
check.

### 12.1 Authorisation helpers — [0001_core.sql](../supabase/migrations/0001_core.sql)

These four are `stable`, `security definer`, granted to `authenticated` and revoked from
`public`. They are SECURITY DEFINER because an RLS policy on `memberships` that needed to
read `memberships` would be circular: the function reads the table without the caller
needing their own `select` privilege on it.

| Function                | Signature                                                                    | What it guarantees                                                                                                                                                                                                                                                                        |
| ----------------------- | ---------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `app_membership`        | `(p_workspace uuid) returns table (role app_role, status membership_status)` | The caller's own membership row for a workspace, or no row. It filters on `user_id = auth.uid()`, so it can only ever report on the caller. Used where a policy or caller needs the role **and** the status together.                                                                     |
| `app_is_active_member`  | `(p_workspace uuid) returns boolean`                                         | True only for a **currently** active member. This single predicate appears in every RLS policy, and it is what makes suspension effective against an already-issued session: the suspended user's next query re-evaluates it and returns nothing. No session invalidation step is needed. |
| `app_is_super_admin`    | `(p_workspace uuid) returns boolean`                                         | True only when the caller is an **active** `super_admin` of that workspace. A suspended Super Admin is not one. Gates workspace settings, the shared subject catalogue, reference data writes, the roster read and the audit read.                                                        |
| `app_active_workspaces` | `() returns setof uuid`                                                      | Every workspace the caller is actively a member of, for policies that filter a list rather than test one id.                                                                                                                                                                              |

### 12.2 Maintenance triggers — [0001_core.sql](../supabase/migrations/0001_core.sql), [0004_content.sql](../supabase/migrations/0004_content.sql)

| Function                 | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `app_touch_updated_at()` | `before update` trigger setting `new.updated_at := now()`. Attached to `workspaces`, `profiles`, `memberships`, `subjects`, `classes`, `terms`, `syllabus_topics`, `schedule_slots`, `period_exceptions`, `calendar_days`, `extra_periods`, `lessons`, `quizzes`, `quiz_results`, `class_logs`, `tasks`, `resources`, `push_subscriptions`. `plpgsql`, `search_path` pinned, **not** SECURITY DEFINER — a trigger already runs in the writer's transaction. The application never sets `updated_at`, so it cannot forget to.                                                                                                                                                                                                                                                                        |
| `app_bump_version()`     | `before update` trigger on `lessons` and `quizzes` setting `new.version := old.version + 1`. This is what makes the optimistic-concurrency check undefeatable by a code path that forgets to increment: the client's `expectedVersion` filter in the `WHERE` clause always compares against a number the database maintains.                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `app_handle_new_user()`  | `after insert on auth.users`, and since [0039](../supabase/migrations/0039_claim_on_confirmation_and_no_class_delete.sql) also `after update of email_confirmed_at` when an address is first confirmed. SECURITY DEFINER, because it writes `public.profiles` from a trigger on an `auth` table. It inserts a `profiles` row (`on conflict do nothing`, so it is idempotent), taking `display_name` from `raw_user_meta_data`, and then, **only if `email_confirmed_at` is set**, claims any outstanding invitation for `lower(new.email)` — setting `user_id`, `status = 'active'`, `activated_at = now()` and clearing `invited_email`. This is how an invited teacher becomes active **without the client ever writing to `memberships`**, which is why that table needs no write policy at all. |

### 12.3 Atomic operations — [0005_operations.sql](../supabase/migrations/0005_operations.sql)

All five are SECURITY DEFINER with a pinned `search_path`, and all five are revoked from
`public`, `authenticated` **and** `anon` and granted **only to `service_role`**. They run
with elevated rights and write tables that no user token may touch, so the Worker's
service-role paths are the only callers.

| Function                  | Signature                                                                                                                                                               | What it guarantees                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `app_rate_limit_hit`      | `(p_bucket text, p_limit integer, p_window_seconds integer) returns boolean`                                                                                            | Atomicity. The window start is the floor of `now()` to `p_window_seconds`; then one `insert … on conflict (bucket, window_start) do update set count = count + 1 returning count` performs the increment **and** the read as a single statement, so two concurrent callers cannot both observe the same pre-increment value. Returns `count <= p_limit`.                                                                                                                                                                                                                           |
| `app_ai_reserve`          | `(p_workspace uuid, p_user uuid, p_idempotency_key text, p_request_hash text, p_today date)`                                                                            | Locks the workspace before checking the idempotency key. Returns `replay` with the saved response, `in_flight` for a pending request, or `key_reused` for a different hash. New attempts are checked against any configured daily caps before a pending request is inserted. Returned limit fields are nullable. Usage counts reflect completed attempts.                                                                                                                                                                                                                          |
| `app_ai_complete`         | `(p_request_id uuid, p_status text, p_response jsonb, p_mode text, p_model text, p_latency_ms int, p_input_tokens int, p_output_tokens int, p_today date) returns void` | That the stored response and the usage row are written together. It locks the `ai_requests` row `FOR UPDATE`, sets `status` to `ok` or `failed`, stores `response` **only** when the status is `ok`, sets `completed_at`, and inserts the `ai_usage` row using the workspace and user from the request row rather than from its arguments. Usage is recorded for every outcome, including failures — but because the row carries `status`, a failed call is distinguishable, and the quota counting in `app_ai_reserve` counts rows regardless of status.                          |
| `app_claim_reminder`      | `(p_workspace uuid, p_subscription uuid, p_run_date date) returns boolean`                                                                                              | That exactly one caller wins. `insert into reminder_runs … on conflict (subscription_id, run_date) do nothing`, then `get diagnostics row_count` and return whether this call inserted the row. However many 15-minute cron invocations overlap or are retried, one reminder is sent per subscription per date.                                                                                                                                                                                                                                                                    |
| `app_prune_ephemeral`     | `() returns void`, `language sql`                                                                                                                                       | Bounded growth on a free-tier database. Four deletes: `ai_requests` past `expires_at`, `import_previews` past `expires_at`, `rate_limits` with `window_start` older than two hours, and `reminder_runs` with `run_date` older than 90 days. Called on every cron tick, before the push capability is even checked, so housekeeping does not depend on push being configured.                                                                                                                                                                                                       |
| `app_claim_task_reminder` | `(p_task uuid) returns boolean` ([0036_task_reminders.sql](../supabase/migrations/0036_task_reminders.sql))                                                             | A one-shot sibling of `app_claim_reminder` above, for a single task's reminder rather than a daily one: `update tasks set reminder_sent_at = now() where id = p_task and remind_at is not null and remind_at <= now() and reminder_sent_at is null and not completed`, same `row_count = 1` check. If the Worker's sweep cannot then actually deliver the push — no enabled subscription, or every send fails — it resets `reminder_sent_at` back to `null` itself (not this function): the claim only dedupes overlapping cron ticks, it is not a record that delivery succeeded. |

Since [0040](../supabase/migrations/0040_reminder_budget.sql) the sweep no longer calls
`app_claim_reminder` or `app_claim_task_reminder`; they still exist. It claims task
reminders with one guarded `UPDATE` and uses:

| Function                                                                                      | Granted to      | What it does                                                                                                                                                                       |
| --------------------------------------------------------------------------------------------- | --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `app_claim_reminders(p_workspace, p_subscriptions uuid[], p_run_dates date[]) returns uuid[]` | `service_role`  | Claims several devices at once and returns the ids this caller won.                                                                                                                |
| `app_record_push_results(p_results jsonb) returns void`                                       | `service_role`  | Records a whole run's pushes: success time, failure count (once per failing run), disabling on 404/410 or at 10, and failed `reminder_runs`.                                       |
| `app_release_push_endpoint(p_endpoint, p_p256dh, p_auth) returns void`                        | `authenticated` | Deletes **another** account's subscription for this browser, only if the endpoint and both keys match and the caller is an active member of that row's workspace. Returns nothing. |

**Migration `0040` must be applied before the Worker that calls these is deployed.**

### 12.4 Storage path helpers — [0007_storage.sql](../supabase/migrations/0007_storage.sql)

| Function                                          | Notes                                                                             |
| ------------------------------------------------- | --------------------------------------------------------------------------------- |
| `app_storage_workspace(p_name text) returns uuid` | The first path segment as a uuid, or null if it does not match `^[0-9a-f-]{36}$`. |
| `app_storage_owner(p_name text) returns uuid`     | The second path segment, same rule.                                               |

Both are `language sql`, `immutable`, and — unlike every other function here — are
**neither SECURITY DEFINER nor `search_path`-pinned**. They touch no table, so there is
nothing for a shadowed object to intercept; they exist so the storage policies can
re-derive ownership from the object name and cross-check it against `auth.uid()`, which
is what makes possession of a path not amount to authority.

### 12.5 Invitation claim — [0008_invitation_claim.sql](../supabase/migrations/0008_invitation_claim.sql)

| Function               | Signature                                               | What it guarantees                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ---------------------- | ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `app_claim_invitation` | `() returns table (claimed boolean, workspace_id uuid)` | Links an outstanding invitation to the caller's own account. Exists because `app_handle_new_user` is attached to INSERT on `auth.users` and so can only ever fire for a _new_ account — an invited teacher who already had one was otherwise stuck permanently, with no self-service route, because public registration is disabled. Takes **no arguments**: the email is read from `auth.users` using `auth.uid()`, so a caller cannot claim an invitation addressed to anyone else, and there is no parameter to tamper with. Idempotent. |

The Worker must call this with the **user's own token**, not the service role.
The service-role key carries no `sub` claim, so `auth.uid()` would be null and
the function would always report nothing to claim.
`preMembershipClient` in [worker/supabase.ts](../worker/supabase.ts) exists for
exactly this one call, because the caller is authenticated but not yet a member
and so cannot go through `userClient`.

### 12.6 Sanitised shared content — [0009_shared_content_sanitised.sql](../supabase/migrations/0009_shared_content_sanitised.sql)

| Function            | Signature                                                                            | What it guarantees                                                                                                                                                                                             |
| ------------------- | ------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `app_shared_lesson` | `(p_lesson uuid) returns table (id, title, subject_id, body, shared_by, updated_at)` | A lesson another teacher shared, with the `assessment` and `teacher_notes` sections removed from `body`. The removed set mirrors `SECTION_SPECS[kind].teacherOnly` in [shared/lesson.ts](../shared/lesson.ts). |
| `app_shared_quiz`   | `(p_quiz uuid) returns table (id, title, subject_id, body, shared_by, updated_at)`   | A quiz another teacher shared, with the `answer` object removed from every question.                                                                                                                           |

**Why these exist rather than a row-level policy.** The earlier
`lessons_select_shared` and `quizzes_select_shared` policies granted `SELECT` on
the whole row, and those rows hold the answer key and the teacher's private
notes. Filtering in the route is not sufficient: `GET /api/config` necessarily
gives the browser the Supabase URL and anon key — the client talks to Supabase
Auth directly — so a teacher can query PostgREST themselves and receive whatever
RLS allows. Column-level privileges cannot express it either, because they are
per-role rather than per-row, so revoking `SELECT` on `body` would also stop the
owner editing their own lesson.

Removing the policies and redacting inside a `SECURITY DEFINER` function means a
direct PostgREST call returns the same sanitised payload the API does. Both
policies are dropped by this migration; the owner policies are untouched.

`tests/integration/rls.test.ts` asserts that the raw rows are unreadable by a
colleague, that the functions strip the right fields, and that an outsider, a
suspended teacher and an unshared lesson all receive nothing.

The same migration also tightens `resources_insert_own` and
`resources_update_own` to require that a referenced `lesson_id`, `quiz_id` or
`attachment_id` is owned by the caller — without which a teacher who knew a
colleague's lesson id could publish it to the whole workspace — and adds the
`resources_attachment_fk` foreign key that was missing.

[0038](../supabase/migrations/0038_approval_gates.sql) then added `status = 'approved'` to
both bodies, so material returned to draft or archived stops being served while the share
row stays. The same migration adds `app_library_material_approved(p_workspace, p_lesson,
p_quiz)`, a `security definer` yes/no helper that `resources_select_shared` now uses to
hide an unapproved entry from colleagues.

Both function bodies were **replaced by [0030](../supabase/migrations/0030_trash.sql)**
to add `deleted_at is null` to the content row and to the joined `resources` row. Because
they are SECURITY DEFINER they read past the amended SELECT policies, so without that a
trashed lesson would have stayed readable — and projectable — by every active member
through `GET /api/lessons/:id/presentation`. Nothing else in the bodies changed.

### 12.7 Seed functions — [supabase/seed](../supabase/seed)

Both are SECURITY DEFINER with a pinned `search_path`, revoked from `public`,
`authenticated` and `anon`, and granted only to `service_role`. They are functions rather
than flat scripts so that the bootstrap command and the automated tests arrange identical
fixtures, and so that re-running them is a no-op.

| Function                                                  | What it does                                                                                                                                                                                                                                                                                                                                                                                 |
| --------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `app_seed_catalog(p_workspace uuid)`                      | Inserts the five shared subjects, three terms, five board quotes and three sample calendar days described in §13. Every insert carries `on conflict … do nothing`, so the function is idempotent. SECURITY DEFINER because it writes workspace-wide reference tables that an ordinary member may only read.                                                                                  |
| `app_seed_demo_teacher(p_workspace uuid, p_teacher uuid)` | Creates one demo teacher's classes, timetable, syllabus topics, a fully worked lesson, three tasks and one class log. It raises an exception if `app_seed_catalog` has not run (`'run app_seed_catalog() before app_seed_demo_teacher()'`). It takes the teacher's user id as a parameter because auth users are created through the Supabase Admin API by the bootstrap script, not by SQL. |

### 12.8 The trash — [0030_trash.sql](../supabase/migrations/0030_trash.sql)

Six functions. Five are SECURITY DEFINER with a pinned `search_path`, revoked from
`public` and `anon` and then granted to exactly the one role that needs them; the sixth,
`app_trash_retention_days()`, is `language sql`, `immutable` and touches no table, so
there is nothing for a shadowed object to intercept.

They exist because the SELECT policies hide a trashed row from its own owner (§9), so
every operation on the trash needs to see more than the policy allows. That is the
`app_shared_lesson` pattern of §12.6, and it carries the same obligation: the membership
check RLS would have done is re-asserted **inside** each body, because RLS is no longer
doing it.

None of the four teacher-facing functions takes a workspace or an owner. Whose trash this
is comes from `auth.uid()` inside the function — CLAUDE.md rule 2 enforced in the
database rather than trusted from the Worker. `p_kind` is matched against a fixed list of
four and never interpolated into SQL: these are definer functions, so a table name taken
from a caller would be the whole database.

| Function                   | Signature                                                                                                  | Execute granted to                                             | What it guarantees                                                                                                                                                                                                                                                                                                    |
| -------------------------- | ---------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `app_trash_retention_days` | `() returns integer`                                                                                       | not re-granted                                                 | 7 (since 0031). One number, in one place, read by `app_trash_due` and `app_empty_trash`.                                                                                                                                                                                                                              |
| `app_trash_list`           | `() returns table (kind text, id uuid, title text, deleted_at timestamptz)`                                | `authenticated`                                                | The caller's own trash across all four kinds, newest first, capped at 200. No parameter for whose trash to read: there is deliberately no administrator path, which is why 0030 also narrowed the Owner's widened read.                                                                                               |
| `app_trash_item`           | `(p_kind text, p_id uuid) returns boolean`                                                                 | `authenticated`                                                | Sets `deleted_at = now()` on the caller's own live row. Idempotent — trashing something already trashed returns false and changes nothing, so a double tap or a replayed offline request is a no-op, not a second expiry date.                                                                                        |
| `app_restore_item`         | `(p_kind text, p_id uuid) returns text`                                                                    | `authenticated`                                                | Clears `deleted_at` on the caller's own trashed row, and (since 0038) only the library entries removed by that same trash. Does **not** touch `status`: a lesson that was archived when it was trashed comes back archived, so archive and trash compose rather than collapse.                                        |
| `app_empty_trash`          | `(p_kind text default null, p_id uuid default null) returns integer`                                       | `authenticated`                                                | Both arguments null means everything. It does not delete: it back-dates `deleted_at` past the retention window (since 0038 keeping distinct times distinct, so a restore can still tell them apart) so the ordinary purge collects the rows, and their storage objects, on the next tick. Returns how many it marked. |
| `app_trash_due`            | `(p_limit integer default 50) returns table (kind text, id uuid, workspace_id uuid, storage_paths text[])` | **`service_role` only** (revoked from `authenticated` as well) | What is past the retention window, with the attachment paths the Worker must delete **before** removing rows. `p_limit` bounds the tick against the Workers free plan's 50 subrequests.                                                                                                                               |
| `app_purge_trash`          | `(p_kind text, p_ids uuid[]) returns integer`                                                              | **`service_role` only**                                        | The hard delete, called only once the objects are gone. It re-checks `deleted_at is not null` rather than trusting the caller's id list, so a live row cannot be destroyed by passing its id over the wire.                                                                                                           |

**Why the purge is two functions.** Postgres cannot make the HTTP call that deletes a
file from Supabase Storage — there is no `pg_net` here — so the Worker asks what is due,
deletes the objects, and only then tells the database to remove the rows
([worker/scheduled.ts](../worker/scheduled.ts)). The order is not a detail: rows first
would lose the storage paths and recreate the orphaned-file bug the lesson delete route
was written to fix. Objects first means a failure leaves the row in the trash, and the
purge is therefore **self-healing** — "deleted more than 7 days ago" is still true on
the next tick. No claim table, no retry queue, no bookkeeping.

---

## 13. Migration rules

**Mechanics.** [scripts/db-migrate.mjs](../scripts/db-migrate.mjs) connects over
`DATABASE_URL`, creates `schema_migrations` if it is absent, and reads
`supabase/migrations/*.sql` sorted by filename. For each file it computes a SHA-256 of
the contents and compares it with the recorded checksum.

The rules the script enforces:

1. **Order is filename order.** `0001_core.sql` … `0009_shared_content_sanitised.sql`. The numeric prefix
   is the only sequencing mechanism; there is no dependency graph.
2. **Applied migrations are immutable.** If a file's checksum differs from the one
   recorded, the script prints
   _"Migrations are immutable once applied. Add a new migration instead."_ and exits
   non-zero. It does not guess which side is right.
3. **One transaction per file.** `begin`, run the file, insert the `schema_migrations`
   row, `commit`; on error, `rollback` and exit. A failure therefore leaves the database
   on the last good migration rather than half-way through a broken one. Note that this
   also means a migration containing a statement Postgres cannot run inside a
   transaction would fail.
4. **Re-running is safe.** An already-applied file is skipped.
5. **`--dry-run`** lists the pending files and applies nothing.
6. **Seeds are separate and are not tracked.** `--seed` runs every file in
   `supabase/seed/` after the migrations, on every invocation. That is safe because those
   files only `create or replace function` — they insert nothing by themselves. The
   script prints _"Seed functions loaded. Call them from the bootstrap script."_
7. **RLS lives in one file.** All 29 `enable row level security` statements and every
   policy are in
   [0006_rls.sql](../supabase/migrations/0006_rls.sql), so the access model can be read
   and audited as a whole rather than reconstructed from six migrations. A new table
   means a new migration **and** its policies; a table with RLS on and no matching policy
   returns zero rows, so the failure mode is closed rather than open.

**TLS.** The `pg` client is configured `ssl: { rejectUnauthorized: false }`. The comment
records why: the Supabase pooler presents a certificate chain that varies by region, so
the CA is not pinned. The connection is still encrypted, but the certificate is not
verified.

**What is intentionally not automated.** There is no down-migration, no squash and no
schema-diff generation. Rolling back means writing a new forward migration. A backup
taken with [scripts/backup.mjs](../scripts/backup.mjs) is the recovery path for data.

---

## 14. Seed data

Everything in [supabase/seed](../supabase/seed) is synthetic. There are no real schools,
teachers, pupils or contact details in either file.

### `app_seed_catalog(p_workspace)` — [0001_catalog.sql](../supabase/seed/0001_catalog.sql)

- **Five shared subjects**, all with `owner_id = null` and `visibility = 'shared'`:
  `maths` (Mathematics), `telugu`, `english`, `science`, `social-studies`, each with a
  Telugu name and a colour. The file is explicit that these are **examples, not a fixed
  list**: they are ordinary `subjects` rows with nothing special about them, which is
  precisely the point — a subject a teacher creates an hour from now is indistinguishable
  in shape and flows through planning, AI, quizzes, Class Mode, offline and export
  unchanged.
- **Three terms**, `Term 1`–`Term 3`, with dates computed as offsets from
  `date_trunc('year', current_date)` so the seed is never stale.
- **Five board quotes**, bilingual. Attribution is recorded where it is known
  (`'Attributed to Benjamin Franklin'`, `'Attributed to Alfred Mercier'`), marked as
  unknown where it is (`'Traditional saying — source unknown'`), and left empty
  otherwise, rather than assigned to a plausible-sounding name.
- **Three calendar days** relative to `current_date`: a holiday at +10, a non-teaching
  staff training day at +24, and an `event` at +31. They exist so the Today screen's
  holiday state and the reminder sweep's skip logic are exercisable without waiting for a
  real one.

### `app_seed_demo_teacher(p_workspace, p_teacher)` — [0002_demo.sql](../supabase/seed/0002_demo.sql)

- **Three classes**: Class 6A Maths, Class 6A Telugu, Class 7B Science.
- **Twelve `schedule_slots`** forming a plain six-day week including Saturday — which is
  why the `workspaces.teaching_days` default includes it. A school that does not teach
  Saturday turns it off in settings; no schema change is involved.
- **Four `syllabus_topics`** with real objectives arrays, across Maths, Telugu and
  Science.
- **One fully formed lesson**, `'Multiplication as repeated addition'`, `status
'approved'`, dated tomorrow, with all eight sections populated bilingually and
  `origin: 'teacher'` throughout — nothing in it was generated, and it must not be
  labelled as if it were. It contains a `groups` diagram (`groups: 3, perGroup: 4,
total: 12`, caption `'3 x 4 = 12'`) and an `array` diagram (`rows: 4, columns: 3,
product: 12`, caption `'4 x 3 = 12'`), both with numbers that agree with their
  captions so `checkDiagramConsistency` returns no problems.
- **Three tasks** and **one class log**.
- The function reads the subject and term ids it needs by code, raises an exception if
  the catalogue has not been seeded, and uses `on conflict … do nothing` throughout so a
  second run changes nothing.

### How seeds are invoked

[scripts/bootstrap-super-admin.mjs](../scripts/bootstrap-super-admin.mjs) reuses the
oldest existing workspace or creates one, promotes or creates the Super Admin
`memberships` row, then calls `select app_seed_catalog($1)` and optionally
`select app_seed_demo_teacher($1, $2)`, and finally inserts an `admin.bootstrap` audit
event directly. Auth users are created through the Supabase Admin API by that script, not
by SQL — which is why `app_seed_demo_teacher` takes a user id rather than creating one.
