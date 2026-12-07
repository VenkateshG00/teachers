-- NULL means no application cap. Zero still pauses AI for that scope.
alter table public.workspaces
  alter column ai_per_teacher_per_day drop not null,
  alter column ai_per_teacher_per_day drop default,
  alter column ai_per_workspace_per_day drop not null,
  alter column ai_per_workspace_per_day drop default;

-- Only replace the old default pair. Preserve customized settings and overrides.
update public.workspaces
set ai_per_teacher_per_day = null, ai_per_workspace_per_day = null
where ai_per_teacher_per_day = 25 and ai_per_workspace_per_day = 60;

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
  -- Serialize matching submissions before checking their idempotency key.
  select ai_per_teacher_per_day, ai_per_workspace_per_day
    into v_teacher_limit, v_ws_limit
  from workspaces
  where id = p_workspace
  for update;

  if not found then
    raise exception 'workspace % not found', p_workspace using errcode = 'no_data_found';
  end if;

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

  if v_teacher_limit is not null and v_teacher_used >= v_teacher_limit then
    return query select 'teacher_quota'::text, null::uuid, null::jsonb,
                        v_teacher_used, v_teacher_limit, v_ws_used, v_ws_limit;
    return;
  end if;

  /*
   * The school ceiling still applies, and is NOT raised by an override. A
   * teacher granted 400 in a school allowed 100 gets 100 — otherwise one
   * generous override would quietly spend the whole school's free tier.
   */
  if v_ws_limit is not null and v_ws_used >= v_ws_limit then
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
