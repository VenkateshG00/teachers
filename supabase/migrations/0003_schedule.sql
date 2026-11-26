-- 0003_schedule.sql — the timetable: recurring rules plus three kinds of override.
--
-- Shape follows the Obsidian planner's separation (docs/REFERENCES.md §2): a weekly
-- pattern, per-slot-per-date exceptions, whole-day calendar entries, and one-off
-- extra periods. Keeping them apart makes each query readable; a single generic
-- "exception" table made the Today query unreadable when drafted.
--
-- Times are local `time` values against the workspace timezone, never instants.
-- See shared/time.ts for why (ADR-003).

-- --------------------------------------------------------------- schedule slots
create table schedule_slots (
  id            uuid primary key default gen_random_uuid(),
  workspace_id  uuid not null references workspaces (id) on delete cascade,
  owner_id      uuid not null references auth.users (id) on delete cascade,
  class_id      uuid not null references classes (id)  on delete cascade,
  subject_id    uuid not null references subjects (id) on delete restrict,
  weekday       weekday not null,
  start_time    time not null,
  end_time      time not null,
  period_label  text not null default '' check (length(period_label) <= 40),
  room          text check (length(room) <= 40),
  -- A rule can be retired without deleting the history that references it.
  active_from   date,
  active_until  date,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),

  constraint slots_time_order check (start_time < end_time),
  constraint slots_active_order check (
    active_from is null or active_until is null or active_from <= active_until
  ),
  -- One teacher cannot be in two places at the same moment on the same weekday.
  constraint slots_no_duplicate unique (workspace_id, owner_id, weekday, start_time, class_id)
);

create index slots_owner_day_idx on schedule_slots (workspace_id, owner_id, weekday, start_time);
create index slots_class_idx     on schedule_slots (class_id);

-- ------------------------------------------------------------ period exceptions
-- One slot, one date. `original_date` is never rewritten, which is how
-- "preserve what changed and the original period date" is satisfied.
create table period_exceptions (
  id                      uuid primary key default gen_random_uuid(),
  workspace_id            uuid not null references workspaces (id) on delete cascade,
  owner_id                uuid not null references auth.users (id) on delete cascade,
  slot_id                 uuid not null references schedule_slots (id) on delete cascade,
  original_date           date not null,
  kind                    exception_kind not null,
  moved_to_date           date,
  moved_to_start_time     time,
  moved_to_end_time       time,
  replacement_subject_id  uuid references subjects (id) on delete set null,
  note                    text check (length(note) <= 300),
  created_at              timestamptz not null default now(),
  updated_at              timestamptz not null default now(),

  -- One slot has at most one exception per date; a rerun of an import is a no-op.
  constraint exceptions_unique unique (slot_id, original_date),
  constraint exceptions_moved_target check (
    kind <> 'moved' or moved_to_date is not null
  ),
  constraint exceptions_moved_times check (
    moved_to_start_time is null or moved_to_end_time is null
    or moved_to_start_time < moved_to_end_time
  ),
  constraint exceptions_replacement check (
    kind <> 'replaced' or replacement_subject_id is not null
  ),
  -- A cancellation carries no destination.
  constraint exceptions_cancel_clean check (
    kind <> 'cancelled' or (moved_to_date is null and replacement_subject_id is null)
  )
);

create index exceptions_date_idx on period_exceptions (workspace_id, owner_id, original_date);
create index exceptions_moved_idx on period_exceptions (workspace_id, owner_id, moved_to_date)
  where moved_to_date is not null;

-- ----------------------------------------------------------------- calendar days
-- Workspace-wide: holidays and non-teaching days apply to everyone.
create table calendar_days (
  id            uuid primary key default gen_random_uuid(),
  workspace_id  uuid not null references workspaces (id) on delete cascade,
  date          date not null,
  kind          calendar_day_kind not null,
  label         text not null check (length(trim(label)) between 1 and 120),
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),

  constraint calendar_days_unique unique (workspace_id, date)
);

create index calendar_days_idx on calendar_days (workspace_id, date);

-- ---------------------------------------------------------------- extra periods
create table extra_periods (
  id            uuid primary key default gen_random_uuid(),
  workspace_id  uuid not null references workspaces (id) on delete cascade,
  owner_id      uuid not null references auth.users (id) on delete cascade,
  class_id      uuid not null references classes (id)  on delete cascade,
  subject_id    uuid not null references subjects (id) on delete restrict,
  date          date not null,
  start_time    time not null,
  end_time      time not null,
  period_label  text not null default '' check (length(period_label) <= 40),
  room          text check (length(room) <= 40),
  note          text check (length(note) <= 300),
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),

  constraint extra_time_order check (start_time < end_time),
  constraint extra_unique unique (workspace_id, owner_id, date, start_time, class_id)
);

create index extra_periods_date_idx on extra_periods (workspace_id, owner_id, date);

-- --------------------------------------------------------------- carry forwards
-- "This topic was not finished — pick it up here."
--
-- Deliberate divergence from the Obsidian planner's index-remap queue
-- (docs/REFERENCES.md §2.4): a queue remap loses the reason and the original date
-- after the second shift. An explicit record keeps both, which the brief requires
-- and which the weekly review needs in order to explain its revision suggestions.
create table carry_forwards (
  id               uuid primary key default gen_random_uuid(),
  workspace_id     uuid not null references workspaces (id) on delete cascade,
  owner_id         uuid not null references auth.users (id) on delete cascade,
  topic_id         uuid not null references syllabus_topics (id) on delete cascade,
  from_period_date date not null,
  to_period_date   date not null,
  to_period_key    text not null check (length(to_period_key) between 1 and 120),
  reason           text not null check (
                     reason in ('not_covered','ran_out_of_time','class_cancelled','needs_revision')),
  note             text not null default '' check (length(note) <= 300),
  resolved_at      timestamptz,
  created_at       timestamptz not null default now(),

  constraint carry_forward_order check (from_period_date <= to_period_date),
  -- Carrying the same topic from the same date twice is the same action.
  constraint carry_forward_unique unique (topic_id, from_period_date)
);

create index carry_forwards_open_idx
  on carry_forwards (workspace_id, owner_id, to_period_date)
  where resolved_at is null;

create trigger slots_touch       before update on schedule_slots    for each row execute function app_touch_updated_at();
create trigger exceptions_touch  before update on period_exceptions for each row execute function app_touch_updated_at();
create trigger calendar_touch    before update on calendar_days     for each row execute function app_touch_updated_at();
create trigger extra_touch       before update on extra_periods     for each row execute function app_touch_updated_at();
