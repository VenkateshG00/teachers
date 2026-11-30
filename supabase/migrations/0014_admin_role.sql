-- 0014_admin_role.sql — a third role, so a school's office staff are not the owner.
--
-- The gap this closes. Two roles existed, `super_admin` and `teacher`, and the
-- invite route hardcoded `role: 'teacher'` — so a principal could only have an
-- administrator's powers by being the single bootstrapped Super Admin. A school
-- has an owner AND office staff, and they are not the same person.
--
-- What each role is for:
--
--   super_admin   the owner. Everything an administrator can do, plus appointing
--                 and removing administrators, and the settings that decide what
--                 the school spends (the AI provider and its ceilings).
--   admin         the principal or office. Invites, suspends and reinstates
--                 teachers; edits school settings; reads the audit log.
--   teacher       their own work.
--
-- WHAT AN ADMINISTRATOR STILL CANNOT DO, and why it is left alone:
--
-- Read a teacher's lessons. `0006_rls.sql` names `super_admin` nine times — for
-- workspace settings, memberships and the shared catalogue — and ZERO times on
-- lessons, quizzes or results. Teacher content is `owner_id = auth.uid()` and
-- nothing in the role system changes that. Adding a role must not quietly widen
-- the strongest guarantee the product makes; the read-only "view as" feature
-- that follows is the one deliberate, audited exception, and it is built on top
-- of this rather than by loosening these policies.
--
-- Appointing administrators stays with the Super Admin. Otherwise an
-- administrator could promote a colleague, or themselves, and the distinction
-- between owner and staff would last exactly one request.

alter type app_role add value if not exists 'admin';

-- A new predicate rather than editing `app_is_super_admin`: the two questions
-- are genuinely different, and every policy that asks "is this the owner?"
-- must keep asking exactly that.
create or replace function app_is_admin(p_workspace uuid)
returns boolean
language sql
stable
security definer
set search_path = public, pg_catalog
as $$
  select exists (
    select 1 from memberships m
    where m.workspace_id = p_workspace
      and m.user_id = auth.uid()
      and m.status = 'active'
      -- Suspension is tested above, so removing an administrator's access takes
      -- effect on their next request rather than when their session expires.
      --
      -- `::text` is NOT tidy-up-able. The migration runner wraps each file in a
      -- transaction, and Postgres refuses to USE an enum value added in the
      -- same transaction -- comparing `m.role in ('super_admin','admin')`
      -- would coerce 'admin' to app_role and fail the whole migration with
      -- "unsafe use of new value of enum type". Comparing as text sidesteps
      -- that. The cost is one enum-to-text cast on a lookup already keyed by
      -- (workspace_id, user_id).
      and m.role::text in ('super_admin', 'admin')
  );
$$;

comment on function app_is_admin(uuid) is
  'True for an active super_admin OR admin. Use for school administration. Use app_is_super_admin for anything that appoints a role or decides what the school spends.';

revoke execute on function app_is_admin(uuid) from public;
grant  execute on function app_is_admin(uuid) to authenticated;

-- ---------------------------------------------------------------- policies
--
-- Only the policies an ADMINISTRATOR should reach are widened. The membership
-- UPDATE policy is deliberately NOT among them: changing a role is appointment,
-- and that remains the owner's.

-- School settings: an administrator may read and edit them.
drop policy if exists workspaces_update_admin on workspaces;
create policy workspaces_update_admin on workspaces for update to authenticated
  using (app_is_admin(id))
  with check (app_is_admin(id));

-- The shared subject catalogue: an administrator maintains it.
drop policy if exists subjects_write_admin on subjects;
create policy subjects_write_admin on subjects for insert to authenticated
  with check (app_is_admin(workspace_id) and visibility = 'shared' and owner_id is null);

do $$
begin
  -- Suspending and reinstating a teacher is administration; appointing is not.
  -- Postgres has no way to restrict an UPDATE to specific COLUMNS in a policy,
  -- so the route layer enforces that an administrator may only move `status`
  -- (worker/routes/admin.ts), and this policy admits the statement at all.
  if not exists (
    select 1 from pg_policies
    where schemaname = 'public' and tablename = 'memberships'
      and policyname = 'memberships_update_admin_status'
  ) then
    create policy memberships_update_admin_status on memberships for update to authenticated
      using (app_is_admin(workspace_id))
      with check (app_is_admin(workspace_id));
  end if;
end
$$;

comment on policy memberships_update_admin_status on memberships is
  'Admits the statement for an administrator so they can suspend or reinstate a teacher. Postgres cannot restrict a policy to one COLUMN, so the route is what stops an administrator writing `role` — see requireSuperAdmin on the role-change path.';
