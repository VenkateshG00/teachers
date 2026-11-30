-- 0017_admin_role_actually_works.sql — make the `admin` role functional, and
-- finish the guard that 0015 half-wrote.
--
-- 0014 widened the ROUTES to `requireAdmin` but left the POLICIES behind them on
-- `app_is_super_admin`. The routes read through the caller's own client, so an
-- administrator passed every authorisation check and then read zero rows. No
-- error, no clue: the administration area opened and was blank.
--
-- The roster was the worst of it. `memberships_select_admin` still required the
-- owner, so `memberships_select_self` was the only policy that matched and an
-- administrator saw exactly one row -- their own. They could therefore never
-- obtain the membership `id` that `PATCH /api/admin/teachers/:id/status`
-- needs, which made suspension -- the role's headline power -- unreachable
-- through the interface even though every check behind it would have passed.
--
-- The lesson, since this is the third time today the same shape has appeared:
-- changing who may call a route is only half a change. The policy decides what
-- the call returns, and a widened route over an unwidened policy fails by
-- returning NOTHING, which is the hardest failure to notice.
--
-- What is widened here is metadata only -- who is in the school, what they used,
-- what happened. Lessons, quizzes and results stay `owner_id`-scoped, so an
-- administrator still cannot read a teacher's work.

-- -------------------------------------------------- reads an administrator needs
drop policy if exists memberships_select_admin on memberships;
create policy memberships_select_admin on memberships for select to authenticated
  using (app_is_admin(workspace_id));

drop policy if exists ai_usage_select_admin on ai_usage;
create policy ai_usage_select_admin on ai_usage for select to authenticated
  using (app_is_admin(workspace_id));

drop policy if exists audit_select_admin on audit_events;
create policy audit_select_admin on audit_events for select to authenticated
  using (app_is_admin(workspace_id));

-- ------------------------------------------- writes an administrator was given
--
-- `POST /api/terms` and `POST /api/calendar` were switched to `requireAdmin`,
-- so an administrator passed the route and then hit
-- "new row violates row-level security policy". Term dates and holidays are
-- office work, so the policies follow the routes.
--
-- `quotes` is deliberately NOT widened: no route for it changed, and widening a
-- policy no route exercises would be unreachable surface.
drop policy if exists terms_admin_write on terms;
create policy terms_admin_write on terms for all to authenticated
  using (app_is_admin(workspace_id))
  with check (app_is_admin(workspace_id));

drop policy if exists calendar_days_admin_write on calendar_days;
create policy calendar_days_admin_write on calendar_days for all to authenticated
  using (app_is_admin(workspace_id))
  with check (app_is_admin(workspace_id));

-- ------------------------------------------------------- a write to nowhere
--
-- 0014's `subjects_write_admin` granted INSERT on the shared catalogue to an
-- administrator, but UPDATE and DELETE still require the owner -- so an
-- administrator could create a shared subject that only the owner could ever
-- correct or remove. And `worker/routes/curriculum.ts` still refuses
-- `visibility: 'shared'` to anyone who is not the owner, so the only way to
-- reach the policy was a direct PostgREST call, which also skips the route's
-- audit write.
--
-- Dropped rather than widened: a write path that exists only outside the API and
-- leaves no audit trail is worse than no write path. If administrators should
-- maintain the catalogue, the ROUTE should allow it and the audit should record
-- it, and that is a deliberate change rather than a side effect of this one.
drop policy if exists subjects_write_admin on subjects;

-- ---------------------------------------------- finish the membership guard
--
-- 0015 kept a trigger after dropping the update policy, for a stated reason:
-- "if a future migration re-adds an update policy on memberships, appointment is
-- still impossible from a user session." That was true of `role` only. It never
-- looked at `status` -- and the grant in 0010 is permanent, so the day anyone
-- re-adds a membership update policy for administrators (which is exactly what
-- 0014 did, for a real reason) an administrator could suspend the owner with one
-- direct call, with only the route standing in the way.
--
-- Suspending the owner is the half of the separation that had no database
-- backstop at all. It has one now.
create or replace function app_guard_membership_identity()
returns trigger
language plpgsql
security definer
set search_path = public, pg_catalog
as $$
begin
  if auth.uid() is null then
    return new;
  end if;

  if new.role is distinct from old.role then
    if not app_is_super_admin(old.workspace_id) then
      raise exception 'only the workspace owner may change a role'
        using errcode = '42501';
    end if;
  end if;

  -- Suspending or reinstating a TEACHER is administration. Doing it to an
  -- administrator or to the owner is the owner's decision. `::text` for the
  -- same enum-in-transaction reason app_is_admin documents.
  if new.status is distinct from old.status
     and old.role::text <> 'teacher'
     and not app_is_super_admin(old.workspace_id) then
    raise exception 'only the workspace owner may suspend an administrator or the owner'
      using errcode = '42501';
  end if;

  -- NULL -> a user is an invitation being claimed. user -> user is forgery.
  if old.user_id is not null and new.user_id is distinct from old.user_id then
    raise exception 'a membership cannot be moved to another user'
      using errcode = '42501';
  end if;

  if new.workspace_id is distinct from old.workspace_id then
    raise exception 'a membership cannot be moved to another workspace'
      using errcode = '42501';
  end if;

  return new;
end;
$$;

comment on policy memberships_select_admin on memberships is
  'An administrator sees the roster: who is in the school, their role and status. Metadata only -- teacher CONTENT stays owner_id-scoped and no role bypasses that.';
