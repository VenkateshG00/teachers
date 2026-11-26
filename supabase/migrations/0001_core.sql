-- 0001_core.sql — workspaces, profiles, memberships, and the authorization helpers
-- every later policy is built from.
--
-- Security posture (checks 05, 06, 07, 41, 49):
--   * RLS is enabled on every application table and the default is DENY. A table with
--     RLS on and no matching policy returns zero rows; we never rely on that alone,
--     but it means a table added without a policy fails closed, not open.
--   * Tenancy is `workspace_id` on every row, and every policy tests it.
--   * Membership status is tested on EVERY policy, not just at sign-in, so suspending
--     a teacher stops an already-issued JWT from reading anything on its next request.

-- ---------------------------------------------------------------- enumerations
-- Mirrored in shared/constants.ts. Change both together.
create type app_role           as enum ('super_admin', 'teacher');
create type membership_status  as enum ('invited', 'active', 'suspended');
create type content_status     as enum ('draft', 'approved', 'archived');
create type output_language    as enum ('en', 'te', 'both');
create type weekday            as enum ('monday','tuesday','wednesday','thursday','friday','saturday','sunday');
create type exception_kind     as enum ('cancelled', 'moved', 'replaced');
create type calendar_day_kind  as enum ('holiday', 'non_teaching', 'event');
create type topic_status       as enum ('not_started', 'in_progress', 'taught', 'needs_revision');
create type subject_visibility as enum ('private', 'shared');

-- ------------------------------------------------------------------ workspaces
create table workspaces (
  id                      uuid primary key default gen_random_uuid(),
  name                    text        not null check (length(trim(name)) between 1 and 120),
  timezone                text        not null default 'Asia/Kolkata',
  teaching_days           weekday[]   not null default
                            '{monday,tuesday,wednesday,thursday,friday,saturday}'::weekday[],
  default_language        output_language not null default 'en',
  -- AI ceilings. A Super Admin may lower these. Nothing in the app raises them, and
  -- there is no paid tier to fall back to (brief §2: never enable billing).
  ai_per_teacher_per_day  integer     not null default 25  check (ai_per_teacher_per_day  between 0 and 500),
  ai_per_workspace_per_day integer    not null default 60  check (ai_per_workspace_per_day between 0 and 2000),
  created_at              timestamptz not null default now(),
  updated_at              timestamptz not null default now()
);

comment on table workspaces is
  'One school. The product launches with a single row but the schema is multi-workspace throughout.';

-- -------------------------------------------------------------------- profiles
-- One row per auth user. Holds only preferences; identity stays in auth.users.
create table profiles (
  id                 uuid primary key references auth.users (id) on delete cascade,
  display_name       text        not null default '' check (length(display_name) <= 120),
  preferred_language output_language not null default 'en',
  onboarded_at       timestamptz,
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now()
);

-- ----------------------------------------------------------------- memberships
-- The authority on who may do what. Server-controlled: no API path lets a client
-- write `role` or `status` (security checks 34, 51). Only worker/routes/admin.ts,
-- running as a verified Super Admin, changes these, and every change is audited.
create table memberships (
  id             uuid primary key default gen_random_uuid(),
  workspace_id   uuid not null references workspaces (id) on delete cascade,
  user_id        uuid references auth.users (id) on delete cascade,
  -- Set while an invitation is outstanding and user_id is still null.
  invited_email  text check (invited_email is null or invited_email = lower(invited_email)),
  role           app_role          not null default 'teacher',
  status         membership_status not null default 'invited',
  invited_at     timestamptz not null default now(),
  activated_at   timestamptz,
  suspended_at   timestamptz,
  suspended_reason text check (length(suspended_reason) <= 300),
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now(),

  -- A person belongs to a workspace once.
  constraint memberships_unique_user   unique (workspace_id, user_id),
  -- An outstanding invitation for an address exists once.
  constraint memberships_unique_invite unique (workspace_id, invited_email),
  -- Either the invitation is outstanding, or it has been claimed by a user.
  constraint memberships_identified check (user_id is not null or invited_email is not null),
  -- An active membership must belong to a real user.
  constraint memberships_active_has_user
    check (status <> 'active' or user_id is not null)
);

create index memberships_user_idx      on memberships (user_id) where user_id is not null;
create index memberships_workspace_idx on memberships (workspace_id, status);
create index memberships_invite_idx    on memberships (lower(invited_email)) where invited_email is not null;

-- ------------------------------------------------------- authorization helpers
--
-- These are SECURITY DEFINER so a policy can read `memberships` without the caller
-- needing their own select permission on it, which would otherwise be circular.
-- `search_path` is pinned on every one of them: without that, a caller who can
-- create objects could shadow `memberships` and defeat the check.

-- The caller's active membership row for a workspace, or no row.
create or replace function app_membership(p_workspace uuid)
returns table (role app_role, status membership_status)
language sql
stable
security definer
set search_path = public, pg_catalog
as $$
  select m.role, m.status
  from memberships m
  where m.workspace_id = p_workspace
    and m.user_id = auth.uid()
  limit 1;
$$;

-- True only for a CURRENTLY active member. This single predicate is what makes
-- suspension effective against an already-issued session: the next query the
-- suspended user makes evaluates it again and returns nothing.
create or replace function app_is_active_member(p_workspace uuid)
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
  );
$$;

create or replace function app_is_super_admin(p_workspace uuid)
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
      and m.role = 'super_admin'
  );
$$;

-- Every workspace the caller is active in. Used by policies that filter a list.
create or replace function app_active_workspaces()
returns setof uuid
language sql
stable
security definer
set search_path = public, pg_catalog
as $$
  select m.workspace_id
  from memberships m
  where m.user_id = auth.uid()
    and m.status = 'active';
$$;

revoke execute on function app_membership(uuid)        from public;
revoke execute on function app_is_active_member(uuid)  from public;
revoke execute on function app_is_super_admin(uuid)    from public;
revoke execute on function app_active_workspaces()     from public;
grant  execute on function app_membership(uuid)        to authenticated;
grant  execute on function app_is_active_member(uuid)  to authenticated;
grant  execute on function app_is_super_admin(uuid)    to authenticated;
grant  execute on function app_active_workspaces()     to authenticated;

-- --------------------------------------------------------------- updated_at
create or replace function app_touch_updated_at()
returns trigger
language plpgsql
set search_path = public, pg_catalog
as $$
begin
  new.updated_at := now();
  return new;
end;
$$;

create trigger workspaces_touch  before update on workspaces  for each row execute function app_touch_updated_at();
create trigger profiles_touch    before update on profiles    for each row execute function app_touch_updated_at();
create trigger memberships_touch before update on memberships for each row execute function app_touch_updated_at();

-- A new auth user gets a profile automatically, so the app never has to create one
-- on a path where it might not have permission.
create or replace function app_handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = public, pg_catalog
as $$
begin
  insert into profiles (id, display_name)
  values (new.id, coalesce(new.raw_user_meta_data ->> 'display_name', ''))
  on conflict (id) do nothing;

  -- Claim any outstanding invitation for this address. This is how an invited
  -- teacher becomes active without the client ever writing to memberships.
  update memberships
     set user_id       = new.id,
         status        = 'active',
         activated_at  = now(),
         invited_email = null
   where invited_email = lower(new.email)
     and user_id is null
     and status = 'invited';

  return new;
end;
$$;

create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function app_handle_new_user();
