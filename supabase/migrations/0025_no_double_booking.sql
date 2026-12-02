-- 0025: one teacher cannot be in two places at once.
--
-- 0003's comment on `slots_no_duplicate` claims "One teacher cannot be in two
-- places at the same moment on the same weekday". The constraint does not do
-- that:
--
--   unique (workspace_id, owner_id, weekday, start_time, class_id)
--
-- `class_id` is in the key, so it catches only an EXACT repeat. Verified
-- against the deployed Worker: the same teacher, the same Monday, the same
-- 09:30, a DIFFERENT class returns 201, and `GET /api/schedule` then lists two
-- periods at 09:30 on one Monday. 09:30-10:10 against 09:45-10:25 is accepted
-- too, since nothing compares ranges at all.
--
-- That was survivable while a teacher only entered her own week -- she would
-- notice. It is not, now the office enters forty of them: the clash is
-- invisible to whoever creates it and discovered by a teacher in a corridor.
--
-- WHY A TRIGGER AND NOT AN EXCLUSION CONSTRAINT. An `exclude using gist`
-- constraint is the textbook answer and was the first version of this file. It
-- needs `btree_gist` for the equality columns, and the test harness runs the
-- real migrations against PGlite, which does not have that extension. A
-- migration that applies to the hosted project and fails in the test suite is
-- worse than a slightly longer trigger: the tests are the only thing that
-- checks these policies at all, and prod and test must run the same SQL.
--
-- RACE SAFETY. A plain read-then-write trigger is not enough: two concurrent
-- inserts would both see no clash. `pg_advisory_xact_lock` serialises the check
-- per (workspace, owner, weekday), which is narrow enough that two teachers --
-- or the same teacher on different days -- never wait on each other. The lock
-- is released when the transaction ends, whichever way it ends.
--
-- THE ACTIVE RANGE IS PART OF THE RULE, which is the subtle half.
-- `active_from` and `active_until` let a period be replaced from a date: the
-- old row stops, the new one starts. Those two SHOULD share a time slot,
-- because they never apply on the same day. `daterange` with a null bound is
-- unbounded in that direction, which is exactly the intended meaning, so two
-- periods conflict only when they genuinely coexist.
--
-- A combined class -- two sections taught together -- is one `classes` row by
-- design, so it is one period and not a clash.

create or replace function app_guard_slot_overlap()
returns trigger
language plpgsql
set search_path = public, pg_catalog
as $$
declare
  v_clash record;
begin
  perform pg_advisory_xact_lock(
    hashtext(new.workspace_id::text || ':' || new.owner_id::text || ':' || new.weekday::text)
  );

  select s.start_time, s.end_time
    into v_clash
    from schedule_slots s
   where s.workspace_id = new.workspace_id
     and s.owner_id     = new.owner_id
     and s.weekday      = new.weekday
     and s.id          <> new.id
     -- Overlap is strict: a period ending at 10:10 and one starting at 10:10
     -- do not clash, which is how a school timetable actually runs.
     and s.start_time   <  new.end_time
     and s.end_time     >  new.start_time
     and daterange(s.active_from, s.active_until)
      && daterange(new.active_from, new.active_until)
   limit 1;

  if found then
    -- 23505 so PostgREST answers 409, which worker/supabase.ts already maps to
    -- `already_exists`. A new error code would need the Worker to learn it;
    -- this reuses the path the duplicate-period case has always taken.
    raise exception
      'this teacher already has a period from % to % on %',
      v_clash.start_time, v_clash.end_time, new.weekday
      using errcode = '23505';
  end if;

  return new;
end;
$$;

drop trigger if exists slots_no_overlap on schedule_slots;
create trigger slots_no_overlap
  before insert or update of weekday, start_time, end_time, owner_id, active_from, active_until
  on schedule_slots
  for each row execute function app_guard_slot_overlap();
