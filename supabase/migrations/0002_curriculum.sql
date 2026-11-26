-- 0002_curriculum.sql — the all-subject curriculum model.
--
-- The brief's hard requirement is that a subject a teacher invents today must work in
-- onboarding, timetables, planning, AI, quizzes, resources, Class Mode, offline
-- downloads, reports and Excel import/export "without a deployment". That is achieved
-- by having NO subject-specific columns, tables or enums anywhere in this schema.
-- A subject is a row. Maths and a teacher's custom "Robotics Club" are the same shape,
-- so every query that joins `subject_id` already supports both.

-- --------------------------------------------------------------------- subjects
create table subjects (
  id            uuid primary key default gen_random_uuid(),
  workspace_id  uuid not null references workspaces (id) on delete cascade,
  -- NULL owner means a shared catalog entry managed by the Super Admin.
  -- A non-null owner is one teacher's private custom subject.
  owner_id      uuid references auth.users (id) on delete cascade,
  code          text not null check (code ~ '^[a-z0-9][a-z0-9_-]{1,39}$'),
  name          text not null check (length(trim(name)) between 1 and 80),
  name_te       text not null default '' check (length(name_te) <= 80),
  colour        text not null default '#1f5f4f' check (colour ~ '^#[0-9a-fA-F]{6}$'),
  visibility    subject_visibility not null default 'private',
  -- Archiving retains every historical lesson, result and report that references it.
  archived      boolean not null default false,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),

  constraint subjects_code_unique unique (workspace_id, code),
  -- A shared subject has no owner; a private one must have one. This pairing is what
  -- the RLS policy relies on, so it is enforced by the database rather than by code.
  constraint subjects_visibility_owner check (
    (visibility = 'shared'  and owner_id is null) or
    (visibility = 'private' and owner_id is not null)
  )
);

create index subjects_workspace_idx on subjects (workspace_id) where not archived;
create index subjects_owner_idx     on subjects (owner_id) where owner_id is not null;

-- ---------------------------------------------------------------------- classes
create table classes (
  id            uuid primary key default gen_random_uuid(),
  workspace_id  uuid not null references workspaces (id) on delete cascade,
  owner_id      uuid not null references auth.users (id) on delete cascade,
  subject_id    uuid not null references subjects (id) on delete restrict,
  name          text not null check (length(trim(name)) between 1 and 80),
  grade         text not null check (length(trim(grade)) between 1 and 20),
  section       text not null default '' check (length(section) <= 20),
  archived      boolean not null default false,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),

  -- One teacher does not keep two identical class/section/subject rows.
  constraint classes_unique unique (workspace_id, owner_id, subject_id, grade, section)
);

create index classes_owner_idx   on classes (workspace_id, owner_id) where not archived;
create index classes_subject_idx on classes (subject_id);

-- ------------------------------------------------------------------------ terms
-- Workspace-wide academic calendar, managed by the Super Admin.
create table terms (
  id            uuid primary key default gen_random_uuid(),
  workspace_id  uuid not null references workspaces (id) on delete cascade,
  name          text not null check (length(trim(name)) between 1 and 60),
  start_date    date not null,
  end_date      date not null,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),

  constraint terms_order  check (start_date <= end_date),
  constraint terms_unique unique (workspace_id, name)
);

create index terms_range_idx on terms (workspace_id, start_date, end_date);

-- -------------------------------------------------------------- syllabus topics
create table syllabus_topics (
  id            uuid primary key default gen_random_uuid(),
  workspace_id  uuid not null references workspaces (id) on delete cascade,
  owner_id      uuid not null references auth.users (id) on delete cascade,
  subject_id    uuid not null references subjects (id) on delete restrict,
  class_id      uuid references classes (id) on delete set null,
  term_id       uuid references terms (id)   on delete set null,
  unit          text not null default '' check (length(unit) <= 120),
  title         text not null check (length(trim(title)) between 1 and 200),
  title_te      text not null default '' check (length(title_te) <= 200),
  -- Learning objectives as a JSON array of strings. Validated by shared/api.ts
  -- before it ever reaches here; the check below is the backstop.
  objectives    jsonb not null default '[]'::jsonb,
  sequence      integer not null default 0 check (sequence between 0 and 999),
  status        topic_status not null default 'not_started',
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),

  constraint topics_objectives_array check (jsonb_typeof(objectives) = 'array'),
  constraint topics_objectives_bounded check (jsonb_array_length(objectives) <= 10)
);

create index topics_owner_idx    on syllabus_topics (workspace_id, owner_id);
create index topics_subject_idx  on syllabus_topics (subject_id, sequence);
create index topics_class_idx    on syllabus_topics (class_id) where class_id is not null;
create index topics_status_idx   on syllabus_topics (workspace_id, owner_id, status);

create trigger subjects_touch  before update on subjects        for each row execute function app_touch_updated_at();
create trigger classes_touch   before update on classes         for each row execute function app_touch_updated_at();
create trigger terms_touch     before update on terms           for each row execute function app_touch_updated_at();
create trigger topics_touch    before update on syllabus_topics for each row execute function app_touch_updated_at();
