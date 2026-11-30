-- 0015_role_escalation_guards.sql — close two privilege-escalation holes that
-- 0014 opened.
--
-- Found by auditing 0014 before it was deployed. Both have the same shape, and
-- it is a shape worth naming because it will recur: **a Postgres policy cannot
-- restrict which COLUMNS an UPDATE writes.** Guarding a column in a route
-- handler is therefore not a guard at all — the browser holds the anon key by
-- design (`GET /api/config`) and can call PostgREST directly, so any check that
-- lives only in a route is optional from the client's point of view.
--
-- HOLE 1 — an administrator could make themselves the owner.
--
-- `0010_grants.sql` grants `update` on `memberships` to `authenticated`. Before
-- 0014 there was NO update policy on that table, so RLS denied every update and
-- the grant was inert. 0014 added `memberships_update_admin_status` so an
-- administrator could suspend a teacher — and with it, the ability to
-- `PATCH /rest/v1/memberships?id=eq.<self>` with `{"role":"super_admin"}`.
-- `worker/routes/admin.ts` refusing that request was irrelevant.
--
-- The policy was also unnecessary: the suspension route uses `serviceClient`,
-- which bypasses RLS entirely. So it is dropped rather than narrowed, which
-- restores "no update policy on memberships" and makes the grant inert again.
--
-- HOLE 2 — an administrator could change what the school spends.
--
-- The settings route uses `userClient`, so administrators genuinely need
-- `workspaces_update_admin`. But that policy admits an update to ANY column,
-- including `ai_provider` and the daily ceilings that the route restricts to
-- the owner. An administrator could switch provider or raise the limits with
-- one direct PostgREST call.
--
-- Here the policy is needed, so the guard goes in a trigger, which fires
-- whatever the path.
--
-- Triggers rather than policies because this is precisely what a policy cannot
-- express. Both check `auth.uid() is not null`: the Worker's service-role
-- client has no `sub` claim, so administration performed by a route that has
-- already authorised the caller still works, while anything carrying a user's
-- JWT is held to the rule.

drop policy if exists memberships_update_admin_status on memberships;

-- Defence in depth: if a future migration re-adds an update policy on
-- memberships, appointment is still impossible from a user session.
create or replace function app_guard_membership_identity()
returns trigger
language plpgsql
security definer
set search_path = public, pg_catalog
as $$
begin
  -- No user session: this is the Worker's service-role client, which has
  -- already authorised the caller. Nothing to re-check.
  if auth.uid() is null then
    return new;
  end if;

  if new.role is distinct from old.role then
    if not app_is_super_admin(old.workspace_id) then
      raise exception 'only the workspace owner may change a role'
        using errcode = '42501';
    end if;
  end if;

  -- Moving a membership to another user or workspace is not an edit, it is
  -- forging one. Never allowed from a user session, owner or not.
  if new.user_id is distinct from old.user_id
     or new.workspace_id is distinct from old.workspace_id then
    raise exception 'a membership cannot be reassigned'
      using errcode = '42501';
  end if;

  return new;
end;
$$;

drop trigger if exists memberships_guard_identity on memberships;
create trigger memberships_guard_identity
  before update on memberships
  for each row execute function app_guard_membership_identity();

-- Hole 2: the columns that decide what the school spends.
create or replace function app_guard_workspace_spend()
returns trigger
language plpgsql
security definer
set search_path = public, pg_catalog
as $$
begin
  if auth.uid() is null then
    return new;
  end if;

  if (
    new.ai_provider           is distinct from old.ai_provider
    or new.ai_model              is distinct from old.ai_model
    or new.ai_reasoning_effort   is distinct from old.ai_reasoning_effort
    or new.ai_fallback_provider  is distinct from old.ai_fallback_provider
    or new.ai_per_teacher_per_day   is distinct from old.ai_per_teacher_per_day
    or new.ai_per_workspace_per_day is distinct from old.ai_per_workspace_per_day
  ) and not app_is_super_admin(old.id) then
    raise exception 'only the workspace owner may change the AI provider or its limits'
      using errcode = '42501';
  end if;

  return new;
end;
$$;

drop trigger if exists workspaces_guard_spend on workspaces;
create trigger workspaces_guard_spend
  before update on workspaces
  for each row execute function app_guard_workspace_spend();

comment on function app_guard_membership_identity() is
  'Blocks role changes and membership reassignment from a user session. Exists because an RLS policy cannot restrict which COLUMNS an update writes, and the browser can call PostgREST directly with the public anon key.';

comment on function app_guard_workspace_spend() is
  'Blocks changes to the AI provider and daily ceilings from anyone but the owner, whatever route is used. Same reason as app_guard_membership_identity.';
