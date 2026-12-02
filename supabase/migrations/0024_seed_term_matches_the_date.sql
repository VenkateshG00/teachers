-- 0024: stop the seed stamping a term that contradicts the row's own date.
--
-- `app_seed_demo_teacher` picks the first term by `start_date` --
--
--   select id into v_term from terms where workspace_id = p_workspace
--     order by start_date limit 1;
--
-- -- and writes it onto every demo row regardless of when that row happens to
-- be dated. The demo lesson in the live workspace is dated 2026-11-27, which is
-- in Term 2, and carried Term 1.
--
-- 0023 could not correct it: its trigger fires only when `term_id` is null,
-- deliberately, so that a term somebody chose on purpose is never overwritten.
-- A value the seed invented is not such a choice, which is why it is corrected
-- here instead, explicitly, rather than by loosening that rule.
--
-- Only rows whose date CONTRADICTS their term are touched, and only where the
-- row has a date to judge by. `syllabus_topics` is left alone: a topic has no
-- date, so which term it belongs to is a planning decision and the seed's
-- answer is as good as any.

-- --------------------------------------------------------- fix the seed itself
--
-- Replaces just the one `select ... into v_term` so future workspaces get a
-- term that matches each row, and keeps the rest of the function untouched.
do $$
declare
  v_src text;
begin
  select prosrc into v_src from pg_proc where proname = 'app_seed_demo_teacher';
  if v_src is null then
    raise notice 'app_seed_demo_teacher not present; nothing to patch';
    return;
  end if;

  -- The demo lesson's own date is what the term should follow. Every demo row
  -- in that function shares `v_date`, so one lookup is right for all of them.
  v_src := replace(
    v_src,
    'select id into v_term    from terms    where workspace_id = p_workspace order by start_date limit 1;',
    'select id into v_term    from terms    where workspace_id = p_workspace'
    || ' and v_date between start_date and end_date order by start_date limit 1;'
  );

  if position('v_date between start_date' in v_src) = 0 then
    -- The function's text is not what this migration expected. Say so loudly
    -- rather than silently leaving the seed wrong: a notice in the migration
    -- log is recoverable, a wrong term that nobody notices is not.
    raise notice 'app_seed_demo_teacher did not match the expected text; seed NOT patched';
    return;
  end if;

  execute format(
    'create or replace function app_seed_demo_teacher(p_workspace uuid, p_teacher uuid) returns void language plpgsql security definer set search_path = public, pg_catalog as %L',
    v_src
  );
end;
$$;

-- -------------------------------------------- realign the rows already written
update lessons l
   set term_id = app_term_for_date(l.workspace_id, l.period_date)
 where l.period_date is not null
   and l.term_id is distinct from app_term_for_date(l.workspace_id, l.period_date)
   and app_term_for_date(l.workspace_id, l.period_date) is not null;

update quiz_results r
   set term_id = app_term_for_date(r.workspace_id, r.taken_on)
 where r.term_id is distinct from app_term_for_date(r.workspace_id, r.taken_on)
   and app_term_for_date(r.workspace_id, r.taken_on) is not null;

update class_logs c
   set term_id = app_term_for_date(c.workspace_id, c.taught_on)
 where c.term_id is distinct from app_term_for_date(c.workspace_id, c.taught_on)
   and app_term_for_date(c.workspace_id, c.taught_on) is not null;
