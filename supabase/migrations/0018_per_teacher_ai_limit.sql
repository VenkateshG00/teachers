-- 0018_per_teacher_ai_limit.sql — a daily AI limit for ONE teacher.
--
-- `workspaces.ai_per_teacher_per_day` applies the same number to everybody. A
-- school is not like that: the maths teacher drafting a quiz for every class
-- needs more than the PE teacher who writes one lesson a fortnight, and the
-- only way to serve the first today is to raise the ceiling for all of them.
--
-- So: an OVERRIDE on the membership, null meaning "use the school's number".
-- Null rather than copying the default in, because a school that later raises
-- its own limit should carry every teacher along without an administrator
-- editing rows one at a time.
--
-- WHO MAY SET IT. The owner, and only the owner — the same line drawn for the
-- provider and the school-wide ceilings in 0015, and for the same reason: this
-- decides what the school spends. An administrator may READ it, because the
-- roster shows it, and the trigger below is what enforces the write, not the
-- route. A route check alone would be optional, since the browser holds the
-- public anon key and can PATCH PostgREST directly.

alter table memberships
  add column ai_daily_limit integer
    check (ai_daily_limit is null or ai_daily_limit between 0 and 500);

comment on column memberships.ai_daily_limit is
  'Overrides workspaces.ai_per_teacher_per_day for this one teacher. Null means follow the school. Only the owner may change it (app_guard_membership_identity).';

-- ------------------------------------------------- the guard, extended again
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

  if new.status is distinct from old.status
     and old.role::text <> 'teacher'
     and not app_is_super_admin(old.workspace_id) then
    raise exception 'only the workspace owner may suspend an administrator or the owner'
      using errcode = '42501';
  end if;

  -- New: a teacher's allowance is spend, not administration.
  if new.ai_daily_limit is distinct from old.ai_daily_limit
     and not app_is_super_admin(old.workspace_id) then
    raise exception 'only the workspace owner may change a teacher''s AI limit'
      using errcode = '42501';
  end if;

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

-- ------------------------------------------------------ the quota decision
--
-- Only the limit lookup changes. Everything else -- the FOR UPDATE that
-- serialises the decision, the counting, the idempotency branches -- is
-- untouched, because this is the function the whole AI budget rests on and the
-- diff should be readable as "where does the teacher's number come from".
create or replace function app_ai_reserve(
  p_workspace uuid,
  p_user uuid,
  p_idempotency_key text,
  p_request_hash text,
  p_today date
)
returns table (
  decision text,
  request_id uuid,
  response jsonb,
  teacher_used integer,
  teacher_limit integer,
  workspace_used integer,
  workspace_limit integer
)
language plpgsql
security definer
set search_path = public, pg_catalog
as $$
declare
  v_existing      ai_requests%rowtype;
  v_teacher_limit integer;
  v_ws_limit      integer;
  v_teacher_used  integer;
  v_ws_used       integer;
  v_override      integer;
  v_request_id    uuid;
begin
  select * into v_existing
  from ai_requests
  where workspace_id = p_workspace and user_id = p_user and idempotency_key = p_idempotency_key;

  if found then
    if v_existing.request_hash <> p_request_hash then
      return query select 'key_reused'::text, v_existing.id, null::jsonb, 0, 0, 0, 0;
      return;
    end if;
    if v_existing.status = 'ok' then
      return query select 'replay'::text, v_existing.id, v_existing.response, 0, 0, 0, 0;
      return;
    end if;
    if v_existing.status = 'pending' then
      return query select 'in_flight'::text, v_existing.id, null::jsonb, 0, 0, 0, 0;
      return;
    end if;
    delete from ai_requests where id = v_existing.id;
  end if;

  select ai_per_teacher_per_day, ai_per_workspace_per_day
    into v_teacher_limit, v_ws_limit
  from workspaces
  where id = p_workspace
  for update;

  if not found then
    raise exception 'workspace % not found', p_workspace using errcode = 'no_data_found';
  end if;

  /*
   * The per-teacher override, read INSIDE the same lock as the workspace
   * numbers. Outside it, a limit raised at the moment a teacher was being
   * refused could let two concurrent requests disagree about the ceiling.
   */
  select ai_daily_limit into v_override
  from memberships
  where workspace_id = p_workspace and user_id = p_user;

  if v_override is not null then
    v_teacher_limit := v_override;
  end if;

  select count(*) into v_teacher_used
  from ai_usage
  where workspace_id = p_workspace and user_id = p_user and used_on = p_today;

  select count(*) into v_ws_used
  from ai_usage
  where workspace_id = p_workspace and used_on = p_today;

  if v_teacher_used >= v_teacher_limit then
    return query select 'teacher_quota'::text, null::uuid, null::jsonb,
                        v_teacher_used, v_teacher_limit, v_ws_used, v_ws_limit;
    return;
  end if;

  /*
   * The school ceiling still applies, and is NOT raised by an override. A
   * teacher granted 400 in a school allowed 100 gets 100 — otherwise one
   * generous override would quietly spend the whole school's free tier.
   */
  if v_ws_used >= v_ws_limit then
    return query select 'workspace_quota'::text, null::uuid, null::jsonb,
                        v_teacher_used, v_teacher_limit, v_ws_used, v_ws_limit;
    return;
  end if;

  insert into ai_requests (workspace_id, user_id, idempotency_key, request_hash, status)
  values (p_workspace, p_user, p_idempotency_key, p_request_hash, 'pending')
  returning id into v_request_id;

  return query select 'allowed'::text, v_request_id, null::jsonb,
                      v_teacher_used, v_teacher_limit, v_ws_used, v_ws_limit;
end;
$$;
