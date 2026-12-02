-- 0023: a row's term is DERIVED from its date, not chosen in a form.
--
-- THE PROBLEM. Every client write hard-codes `termId: null` --
-- src/screens/Assistant.tsx, src/screens/AfterClass.tsx and both importers. So
-- `lessons.term_id`, `quizzes.term_id`, `quiz_results.term_id`,
-- `class_logs.term_id` and `syllabus_topics.term_id` were always null, the
-- `?termId=` filter on five list endpoints could only ever match nothing, and
-- `terms_admin_write` (0017) guarded a table nothing wrote. A principal could
-- not ask "how did Class 6 do in Term 1".
--
-- WHY A TRIGGER AND NOT A PICKER. The alternative was a term dropdown on every
-- screen that writes. That is worse in three ways:
--
--   1. A teacher recording Monday's result does not want to be asked which
--      term it is. She knows the date; the school knows the terms.
--   2. A dropdown can be wrong. A date cannot: a result taken on 2026-07-15
--      belongs to whichever term contains 2026-07-15, and nothing else.
--   3. A picker would have to be added to every present and future write path,
--      and forgotten once. This cannot be forgotten, and it covers the
--      spreadsheet importers for free.
--
-- `terms_range_idx on terms (workspace_id, start_date, end_date)` has existed
-- since 0002. The schema was built for this lookup; nothing ever performed it.
--
-- NOT RETROSPECTIVE BY ACCIDENT. The trigger fires only when `term_id` is
-- null, so an explicit term in a request still wins, and it never overwrites a
-- term somebody set deliberately.

-- --------------------------------------------------------------- the lookup
--
-- STABLE, so the planner may call it once per statement. SECURITY INVOKER (the
-- default) deliberately: `terms` is workspace reference data that every active
-- member may already read, so the caller's own RLS is the correct boundary and
-- a definer-rights function here would be privilege for no reason.
create or replace function app_term_for_date(p_workspace uuid, p_on date)
returns uuid
language sql
stable
set search_path = public, pg_catalog
as $$
  select id
  from terms
  where workspace_id = p_workspace
    and p_on between start_date and end_date
  -- Terms should not overlap, but nothing in the schema forbids it, so the
  -- earliest match is chosen rather than letting the row order decide.
  order by start_date
  limit 1;
$$;

-- ------------------------------------------------------------- the trigger
--
-- One function for every table, taking the name of its date column as a
-- trigger argument, because the five tables keep that date under five
-- different names (`period_date`, `taken_on`, `taught_on`, ...). Five
-- near-identical functions is five places for a typo that nobody would see:
-- a wrong column name yields NULL, and a term that is quietly never set is
-- exactly the bug this migration exists to fix.
create or replace function app_set_term_from_date()
returns trigger
language plpgsql
set search_path = public, pg_catalog
as $$
declare
  v_column text := tg_argv[0];
  v_date   date;
begin
  -- An explicitly supplied term always wins.
  if new.term_id is not null then
    return new;
  end if;

  v_date := (to_jsonb(new) ->> v_column)::date;
  if v_date is null then
    return new;
  end if;

  new.term_id := app_term_for_date(new.workspace_id, v_date);
  return new;
end;
$$;

-- `lessons.period_date` is nullable: a lesson not attached to a period has no
-- date and therefore, correctly, no term.
drop trigger if exists lessons_term on lessons;
create trigger lessons_term before insert or update on lessons
  for each row execute function app_set_term_from_date('period_date');

drop trigger if exists quiz_results_term on quiz_results;
create trigger quiz_results_term before insert or update on quiz_results
  for each row execute function app_set_term_from_date('taken_on');

drop trigger if exists class_logs_term on class_logs;
create trigger class_logs_term before insert or update on class_logs
  for each row execute function app_set_term_from_date('taught_on');

-- `quizzes` carries no date of its own, so the day it was written is the only
-- honest answer. A quiz is authored for the term it is authored in.
drop trigger if exists quizzes_term on quizzes;
create trigger quizzes_term before insert or update on quizzes
  for each row execute function app_set_term_from_date('created_at');

-- `syllabus_topics` is deliberately left out. A topic has no date: which term
-- it is taught in is a planning decision, which is why the Syllabus screen
-- offers a term field. Guessing from `created_at` would mean the term a
-- teacher happened to type it in, which is not the same thing and would be
-- wrong more often than it was right.

-- ------------------------------------------------------------- the backfill
--
-- Existing rows predate the trigger. Done with the lookup rather than by hand
-- so the backfill cannot disagree with what the trigger will do from now on.
update lessons     set term_id = app_term_for_date(workspace_id, period_date)
  where term_id is null and period_date is not null;
update quiz_results set term_id = app_term_for_date(workspace_id, taken_on)
  where term_id is null;
update class_logs  set term_id = app_term_for_date(workspace_id, taught_on)
  where term_id is null;
update quizzes     set term_id = app_term_for_date(workspace_id, created_at::date)
  where term_id is null;
