-- 0004_content.sql — lessons, quizzes, class-level results, logs, tasks, quotes,
-- resources, explicit sharing, and private attachments.
--
-- Sharing rule the brief states twice and this schema enforces structurally:
-- "Sharing a lesson must never grant access to class notes, private attachments, or
-- results." `resource_shares` can only ever name a lesson, quiz, worksheet, link or
-- file. There is no row shape in which a class_log or a quiz_result can be shared,
-- so the leak is not a policy mistake waiting to happen — it is unrepresentable.

-- ---------------------------------------------------------------------- lessons
create table lessons (
  id               uuid primary key default gen_random_uuid(),
  workspace_id     uuid not null references workspaces (id) on delete cascade,
  owner_id         uuid not null references auth.users (id) on delete cascade,
  subject_id       uuid not null references subjects (id) on delete restrict,
  class_id         uuid references classes (id)         on delete set null,
  topic_id         uuid references syllabus_topics (id) on delete set null,
  term_id          uuid references terms (id)           on delete set null,
  title            text not null check (length(trim(title)) between 1 and 200),
  -- `slot:<uuid>:<date>` or `extra:<uuid>` — the ResolvedPeriod key from shared/day.ts.
  period_key       text check (length(period_key) <= 120),
  period_date      date,
  duration_minutes integer not null default 40 check (duration_minutes between 5 and 240),
  -- The section-keyed LessonBody. Validated by shared/lesson.ts in the Worker before
  -- it is written; these checks are the database's own backstop.
  body             jsonb not null,
  status           content_status not null default 'draft',
  -- Optimistic concurrency: a stale write is a 409, never a silent overwrite.
  version          integer not null default 0,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),

  constraint lessons_body_object   check (jsonb_typeof(body) = 'object'),
  constraint lessons_body_sections check (jsonb_typeof(body -> 'sections') = 'object'),
  constraint lessons_body_version  check ((body ->> 'version') = '1'),
  -- A period-attached lesson needs the date too, or Today cannot place it.
  constraint lessons_period_pair   check (period_key is null or period_date is not null)
);

create index lessons_owner_idx   on lessons (workspace_id, owner_id, updated_at desc);
create index lessons_period_idx  on lessons (workspace_id, owner_id, period_date) where period_date is not null;
create index lessons_subject_idx on lessons (subject_id);
create index lessons_topic_idx   on lessons (topic_id) where topic_id is not null;
-- One lesson per period per teacher; re-running an import does not duplicate.
create unique index lessons_period_unique
  on lessons (workspace_id, owner_id, period_key)
  where period_key is not null;

-- --------------------------------------------------------------------- quizzes
create table quizzes (
  id            uuid primary key default gen_random_uuid(),
  workspace_id  uuid not null references workspaces (id) on delete cascade,
  owner_id      uuid not null references auth.users (id) on delete cascade,
  subject_id    uuid not null references subjects (id) on delete restrict,
  class_id      uuid references classes (id)         on delete set null,
  topic_id      uuid references syllabus_topics (id) on delete set null,
  term_id       uuid references terms (id)           on delete set null,
  lesson_id     uuid references lessons (id)         on delete set null,
  title         text not null check (length(trim(title)) between 1 and 200),
  -- QuizBody, including the answer key. Never served to a student-facing view;
  -- shared/present.ts builds the projector payload without it.
  body          jsonb not null,
  status        content_status not null default 'draft',
  version       integer not null default 0,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),

  constraint quizzes_body_object    check (jsonb_typeof(body) = 'object'),
  constraint quizzes_body_questions check (jsonb_typeof(body -> 'questions') = 'array'),
  constraint quizzes_body_version   check ((body ->> 'version') = '1')
);

create index quizzes_owner_idx   on quizzes (workspace_id, owner_id, updated_at desc);
create index quizzes_subject_idx on quizzes (subject_id);
create index quizzes_lesson_idx  on quizzes (lesson_id) where lesson_id is not null;

-- ---------------------------------------------------------------- quiz results
-- Class level only. There is no student table and no student identity column
-- anywhere in this schema; that is a scope decision, not an omission (brief §6).
create table quiz_results (
  id              uuid primary key default gen_random_uuid(),
  workspace_id    uuid not null references workspaces (id) on delete cascade,
  owner_id        uuid not null references auth.users (id) on delete cascade,
  quiz_id         uuid not null references quizzes (id) on delete cascade,
  class_id        uuid not null references classes (id) on delete cascade,
  term_id         uuid references terms (id) on delete set null,
  taken_on        date not null,
  -- The denominator. Reports show it rather than implying one.
  present_count   integer not null check (present_count between 0 and 500),
  average_percent numeric(5,2) check (average_percent between 0 and 100),
  notes           text not null default '' check (length(notes) <= 5000),
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),

  constraint quiz_results_unique unique (quiz_id, class_id, taken_on)
);

create index quiz_results_owner_idx on quiz_results (workspace_id, owner_id, taken_on desc);
create index quiz_results_class_idx on quiz_results (class_id, taken_on desc);

create table quiz_question_results (
  id               uuid primary key default gen_random_uuid(),
  result_id        uuid not null references quiz_results (id) on delete cascade,
  question_id      text not null check (length(question_id) between 1 and 64),
  correct_count    integer not null check (correct_count   between 0 and 500),
  incorrect_count  integer not null check (incorrect_count between 0 and 500),

  constraint question_results_unique unique (result_id, question_id)
);

-- ------------------------------------------------------------------ class logs
-- Private to the teacher who wrote them. Never shareable (see note at the top).
create table class_logs (
  id               uuid primary key default gen_random_uuid(),
  workspace_id     uuid not null references workspaces (id) on delete cascade,
  owner_id         uuid not null references auth.users (id) on delete cascade,
  class_id         uuid not null references classes (id)  on delete cascade,
  subject_id       uuid not null references subjects (id) on delete restrict,
  topic_id         uuid references syllabus_topics (id) on delete set null,
  term_id          uuid references terms (id)           on delete set null,
  lesson_id        uuid references lessons (id)         on delete set null,
  taught_on        date not null,
  what_was_taught  text not null default '' check (length(what_was_taught) <= 5000),
  what_worked      text not null default '' check (length(what_worked)     <= 5000),
  common_mistakes  text not null default '' check (length(common_mistakes) <= 5000),
  next_step        text not null default '' check (length(next_step)       <= 5000),
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now()
);

create index class_logs_owner_idx on class_logs (workspace_id, owner_id, taught_on desc);
create index class_logs_class_idx on class_logs (class_id, taught_on desc);
create index class_logs_topic_idx on class_logs (topic_id) where topic_id is not null;

-- ------------------------------------------------------------------------ tasks
create table tasks (
  id            uuid primary key default gen_random_uuid(),
  workspace_id  uuid not null references workspaces (id) on delete cascade,
  owner_id      uuid not null references auth.users (id) on delete cascade,
  class_id      uuid references classes (id) on delete set null,
  lesson_id     uuid references lessons (id) on delete set null,
  title         text not null check (length(trim(title)) between 1 and 200),
  category      text not null default 'other' check (
                  category in ('worksheet_prep','marking','school_event','meeting','follow_up','other')),
  due_date      date,
  notes         text not null default '' check (length(notes) <= 5000),
  completed     boolean not null default false,
  completed_at  timestamptz,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),

  constraint tasks_completed_pair check (
    (completed and completed_at is not null) or (not completed and completed_at is null)
  )
);

create index tasks_owner_idx on tasks (workspace_id, owner_id, completed, due_date);

-- ----------------------------------------------------------------------- quotes
-- A curated, workspace-wide library. Attribution is stored where it is known and
-- left empty otherwise, rather than guessed.
create table quotes (
  id            uuid primary key default gen_random_uuid(),
  workspace_id  uuid not null references workspaces (id) on delete cascade,
  text_en       text not null default '' check (length(text_en) <= 500),
  text_te       text not null default '' check (length(text_te) <= 500),
  attribution   text not null default '' check (length(attribution) <= 160),
  active        boolean not null default true,
  created_at    timestamptz not null default now(),

  constraint quotes_has_text check (length(trim(text_en)) > 0 or length(trim(text_te)) > 0)
);

create index quotes_active_idx on quotes (workspace_id) where active;

-- -------------------------------------------------------------------- resources
create table resources (
  id            uuid primary key default gen_random_uuid(),
  workspace_id  uuid not null references workspaces (id) on delete cascade,
  owner_id      uuid not null references auth.users (id) on delete cascade,
  kind          text not null check (kind in ('lesson','quiz','worksheet','link','file')),
  title         text not null check (length(trim(title)) between 1 and 200),
  url           text check (length(url) <= 2000),
  lesson_id     uuid references lessons (id) on delete cascade,
  quiz_id       uuid references quizzes (id) on delete cascade,
  attachment_id uuid,
  subject_id    uuid references subjects (id) on delete set null,
  grade         text not null default '' check (length(grade) <= 20),
  language      output_language not null default 'en',
  notes         text not null default '' check (length(notes) <= 5000),
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),

  constraint resources_target check (
    (kind = 'lesson'    and lesson_id is not null) or
    (kind = 'quiz'      and quiz_id   is not null) or
    (kind = 'worksheet' and lesson_id is not null) or
    (kind = 'link'      and url       is not null) or
    (kind = 'file'      and attachment_id is not null)
  )
);

create index resources_owner_idx   on resources (workspace_id, owner_id, updated_at desc);
create index resources_subject_idx on resources (subject_id) where subject_id is not null;

-- Explicit sharing. A row here is the ONLY way another teacher sees someone's work.
create table resource_shares (
  id            uuid primary key default gen_random_uuid(),
  workspace_id  uuid not null references workspaces (id) on delete cascade,
  resource_id   uuid not null references resources (id) on delete cascade,
  shared_by     uuid not null references auth.users (id) on delete cascade,
  shared_at     timestamptz not null default now(),

  constraint resource_shares_unique unique (resource_id)
);

create index resource_shares_ws_idx on resource_shares (workspace_id);

-- ------------------------------------------------------------------ attachments
-- Metadata for objects in the private Supabase Storage bucket. The storage path is
-- generated server-side from ids only, never from a user-supplied filename, so a
-- path-traversal attempt has nothing to traverse (security check 22).
create table attachments (
  id             uuid primary key default gen_random_uuid(),
  workspace_id   uuid not null references workspaces (id) on delete cascade,
  owner_id       uuid not null references auth.users (id) on delete cascade,
  lesson_id      uuid references lessons (id) on delete cascade,
  -- `<workspace_id>/<owner_id>/<attachment_id>` — see worker/routes/attachments.ts.
  storage_path   text not null check (storage_path ~ '^[0-9a-f-]{36}/[0-9a-f-]{36}/[0-9a-f-]{36}$'),
  content_type   text not null check (
                   content_type in ('application/pdf','image/png','image/jpeg','image/webp')),
  size_bytes     integer not null check (size_bytes between 1 and 5242880),
  -- Kept for display only. Never used to build a path.
  original_name  text not null default '' check (length(original_name) <= 255),
  created_at     timestamptz not null default now(),

  constraint attachments_path_unique unique (storage_path)
);

create index attachments_owner_idx  on attachments (workspace_id, owner_id);
create index attachments_lesson_idx on attachments (lesson_id) where lesson_id is not null;

create trigger lessons_touch      before update on lessons      for each row execute function app_touch_updated_at();
create trigger quizzes_touch      before update on quizzes      for each row execute function app_touch_updated_at();
create trigger quiz_results_touch before update on quiz_results for each row execute function app_touch_updated_at();
create trigger class_logs_touch   before update on class_logs   for each row execute function app_touch_updated_at();
create trigger tasks_touch        before update on tasks        for each row execute function app_touch_updated_at();
create trigger resources_touch    before update on resources    for each row execute function app_touch_updated_at();

-- A lesson or quiz write always bumps `version`, so the client's optimistic
-- concurrency check cannot be defeated by a path that forgets to increment it.
create or replace function app_bump_version()
returns trigger
language plpgsql
set search_path = public, pg_catalog
as $$
begin
  new.version := old.version + 1;
  return new;
end;
$$;

create trigger lessons_version before update on lessons for each row execute function app_bump_version();
create trigger quizzes_version before update on quizzes for each row execute function app_bump_version();
