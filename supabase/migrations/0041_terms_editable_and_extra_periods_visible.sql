-- 0041_terms_editable_and_extra_periods_visible.sql — a term can now be
-- edited and removed, and the office can see a colleague's one-off periods
-- when arranging cover.

-- --------------------------------------------------------------- the office sees extra periods
--
-- THE GAP. `extra_periods` got no admin select policy in 0019, and that
-- migration's own comment says so: "AN EXTRA PERIOD IS INVISIBLE HERE."
-- `src/screens/Substitute.tsx` already reads `GET /api/schedule?teacherId=`,
-- which already queries `extra_periods` (worker/routes/schedule.ts,
-- `loadTeachingDays`) and already renders a row labelled "one-off period" the
-- moment one comes back (`shared/day.ts`, `source: 'extra'`) — the query, the
-- type and the label were all built and simply never reachable because RLS
-- returned nothing for a colleague's rows. Mirrors `schedule_slots_select_admin`
-- (0019) exactly: read-only, same reasoning -- this is a timetable fact (a
-- one-off period exists, at this time, for this class), not teacher content.
drop policy if exists extra_periods_select_admin on extra_periods;
create policy extra_periods_select_admin on extra_periods for select to authenticated
  using (app_is_admin(workspace_id));

-- ------------------------------------------------------------------- terms, editable
--
-- `terms_admin_write` (0017) already permits update and delete -- it is
-- declared `for all`, not `for insert` -- so no RLS or grant change is needed
-- to let an administrator correct a term's name or dates, or remove one. What
-- was missing is purely that `PUT`/`DELETE /api/terms/:id` were never written
-- (worker/routes/curriculum.ts had `GET` and `POST` only), and the one real
-- hazard a route would have to handle: `term_id` on `lessons`, `quizzes`,
-- `quiz_results` and `class_logs` is DERIVED FROM DATE ONCE, at the moment
-- each row is written (0023), not recomputed when `terms` itself changes. An
-- edited date range or a deleted term would otherwise leave rows filed under
-- stale or dangling terms, silently wrong for whichever report reads them
-- next.
--
-- The fix reuses 0023's own lookup rather than inventing a second one: after
-- any change to a workspace's terms, re-run `app_term_for_date` for every row
-- that currently names ANY term in the workspace. That is deliberately
-- broader than "rows that named the one term just changed" -- correct for a
-- grown or shifted range (picks up rows that newly fall inside it). Row
-- counts here are a single school's, not a dataset this would be expensive
-- to re-derive.
--
-- WORTH RECORDING, found while testing this rather than designed in: a
-- DELETE needs no help from this function at all. The FK from every table
-- that names a term is `on delete set null` (0002, 0004), which Postgres
-- implements as an UPDATE on the referencing row -- and that row's own
-- `_term` BEFORE UPDATE trigger (0023) fires on it. The trigger's guard, "an
-- explicit term on the incoming row wins", does not protect a value the FK
-- action is itself in the middle of setting to null, so it recomputes from
-- the row's own date right there and finds whichever OTHER term now covers
-- it -- within the same statement that removed the old one, never passing
-- through an unfiled state at all. `app_recompute_terms` still runs after a
-- delete, as a defensive no-op: cheap, and a backstop if a table referencing
-- `terms` is ever added without that trigger.
--
-- SECURITY DEFINER, callable by the admin's own session: `app_is_admin` is
-- checked inside using the caller's own `auth.uid()`, so the service role is
-- never involved and the check cannot be skipped by calling this directly.
create or replace function app_recompute_terms(p_workspace uuid)
returns integer
language plpgsql
security definer
set search_path = public, pg_catalog
as $$
declare
  v_count integer := 0;
  v_n     integer;
begin
  if not app_is_admin(p_workspace) then
    raise exception 'only an administrator may recompute this workspace''s terms'
      using errcode = '42501';
  end if;

  update lessons set term_id = app_term_for_date(workspace_id, period_date)
    where workspace_id = p_workspace and period_date is not null
      and term_id is distinct from app_term_for_date(workspace_id, period_date);
  get diagnostics v_n = row_count; v_count := v_count + v_n;

  update quiz_results set term_id = app_term_for_date(workspace_id, taken_on)
    where workspace_id = p_workspace
      and term_id is distinct from app_term_for_date(workspace_id, taken_on);
  get diagnostics v_n = row_count; v_count := v_count + v_n;

  update class_logs set term_id = app_term_for_date(workspace_id, taught_on)
    where workspace_id = p_workspace
      and term_id is distinct from app_term_for_date(workspace_id, taught_on);
  get diagnostics v_n = row_count; v_count := v_count + v_n;

  update quizzes set term_id = app_term_for_date(workspace_id, created_at::date)
    where workspace_id = p_workspace
      and term_id is distinct from app_term_for_date(workspace_id, created_at::date);
  get diagnostics v_n = row_count; v_count := v_count + v_n;

  return v_count;
end;
$$;

revoke execute on function app_recompute_terms(uuid) from public, anon;
grant  execute on function app_recompute_terms(uuid) to authenticated;
