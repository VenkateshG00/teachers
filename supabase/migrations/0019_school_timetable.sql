-- 0019_school_timetable.sql — let the office enter the timetable once.
--
-- THE PROBLEM. `schedule_slots` is owner-scoped: `owner_id = auth.uid()` for
-- select, insert, update and delete. So every teacher builds their own
-- timetable from scratch, and a forty-teacher school does forty spreadsheet
-- imports of the same master grid. A product review called this the single
-- largest obstacle to a school adopting the product, and it is right: it is
-- the first hour of every teacher's first day, repeated forty times, to
-- re-enter information the office already has.
--
-- THE SHAPE OF THE FIX, and what it deliberately is NOT.
--
-- It is tempting to add a `teacher_id` beside `owner_id` and make slots
-- workspace-owned. That is a bigger change than it looks: every read path,
-- every exception, every lesson-to-period join and `shared/day.ts` all assume
-- `owner_id` identifies whose period it is. Changing that would touch the
-- whole schedule subsystem to express something it already expresses.
--
-- So `owner_id` keeps its meaning — the teacher who teaches this period — and
-- the change is only about WHO MAY WRITE IT. An administrator may create,
-- amend and remove a slot for any active member. Teachers' reads are
-- untouched: they still see exactly `owner_id = auth.uid()`, so nothing about
-- Today, the planner or Class Mode changes for them.
--
-- The guard that makes this safe is below, and it is the important part: an
-- RLS policy cannot restrict which COLUMNS a statement writes, so a policy
-- admitting an administrator to `schedule_slots` admits them to write ANY
-- `owner_id` — including one belonging to no member of this workspace, or to
-- a member of another school entirely. That is checked in a trigger.

-- ------------------------------------------------------- administrator writes
drop policy if exists schedule_slots_admin_write on schedule_slots;
create policy schedule_slots_admin_write on schedule_slots for all to authenticated
  using (app_is_admin(workspace_id))
  with check (app_is_admin(workspace_id));

-- An administrator must be able to see what they are editing. Note this is a
-- timetable, not teacher CONTENT: it says Priya teaches 6A maths at 09:30, not
-- what she plans to say. Lessons, quizzes and results stay owner-scoped.
drop policy if exists schedule_slots_select_admin on schedule_slots;
create policy schedule_slots_select_admin on schedule_slots for select to authenticated
  using (app_is_admin(workspace_id));

-- Exceptions follow the slot. A cancellation entered by the office is useless
-- if the office cannot enter it.
drop policy if exists period_exceptions_admin_write on period_exceptions;
create policy period_exceptions_admin_write on period_exceptions for all to authenticated
  using (app_is_admin(workspace_id))
  with check (app_is_admin(workspace_id));

drop policy if exists period_exceptions_select_admin on period_exceptions;
create policy period_exceptions_select_admin on period_exceptions for select to authenticated
  using (app_is_admin(workspace_id));

-- A class is referenced by a slot, so the office needs to create those too.
drop policy if exists classes_admin_write on classes;
create policy classes_admin_write on classes for all to authenticated
  using (app_is_admin(workspace_id))
  with check (app_is_admin(workspace_id));

drop policy if exists classes_select_admin on classes;
create policy classes_select_admin on classes for select to authenticated
  using (app_is_admin(workspace_id));

-- ------------------------------------------------------------------- the guard
--
-- `owner_id` now arrives from an administrator rather than from `auth.uid()`,
-- so it must be checked. A policy cannot do it: policies decide which ROWS,
-- not which COLUMN VALUES, and the admin policy above admits any `owner_id`
-- at all — including a user in another school, which would silently put a
-- period on a stranger's timetable.
create or replace function app_guard_owned_row_membership()
returns trigger
language plpgsql
security definer
set search_path = public, pg_catalog
as $$
begin
  -- The Worker's service-role paths have already authorised the caller.
  if auth.uid() is null then
    return new;
  end if;

  -- Writing your own row is the ordinary case and needs no lookup.
  if new.owner_id = auth.uid() then
    return new;
  end if;

  if not exists (
    select 1 from memberships m
    where m.workspace_id = new.workspace_id
      and m.user_id = new.owner_id
      and m.status = 'active'
  ) then
    raise exception 'a row can only be assigned to an active member of this school'
      using errcode = '42501';
  end if;

  -- Only an administrator may assign a row to somebody else at all. Without
  -- this, the ordinary owner policies plus a crafted PostgREST call would let
  -- one teacher put a period on another teacher's timetable.
  if not app_is_admin(new.workspace_id) then
    raise exception 'only an administrator may assign this to another teacher'
      using errcode = '42501';
  end if;

  return new;
end;
$$;

drop trigger if exists schedule_slots_guard_owner on schedule_slots;
create trigger schedule_slots_guard_owner
  before insert or update on schedule_slots
  for each row execute function app_guard_owned_row_membership();

drop trigger if exists period_exceptions_guard_owner on period_exceptions;
create trigger period_exceptions_guard_owner
  before insert or update on period_exceptions
  for each row execute function app_guard_owned_row_membership();

drop trigger if exists classes_guard_owner on classes;
create trigger classes_guard_owner
  before insert or update on classes
  for each row execute function app_guard_owned_row_membership();

comment on function app_guard_owned_row_membership() is
  'Stops an owner_id being set to a non-member, or to another teacher by anyone but an administrator. Exists because an RLS policy cannot restrict which COLUMNS a statement writes, and the browser can call PostgREST directly with the public anon key.';
