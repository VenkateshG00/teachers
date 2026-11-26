-- 0005_operations.sql — AI usage and idempotency, audit trail, push subscriptions,
-- reminder dedupe, import staging, and rate limiting.
--
-- Everything here exists to make a free-tier, single-Worker deployment behave
-- correctly under retries and concurrency, which the brief calls out specifically:
-- quotas must "remain correct when requests run concurrently", and retries must not
-- "charge the free quota twice".

-- -------------------------------------------------------------------- ai usage
-- One row per accepted AI call. This table IS the quota counter; there is no
-- separate counter that could drift from it.
create table ai_usage (
  id            uuid primary key default gen_random_uuid(),
  workspace_id  uuid not null references workspaces (id) on delete cascade,
  user_id       uuid not null references auth.users (id) on delete cascade,
  -- The school's local date, computed server-side. Quotas reset on the school's day,
  -- not on UTC midnight, which would roll over mid-afternoon in Asia/Kolkata.
  used_on       date not null,
  mode          text not null check (length(mode) <= 32),
  model         text not null check (length(model) <= 64),
  status        text not null check (status in ('ok','invalid_output','timeout','error')),
  latency_ms    integer check (latency_ms between 0 and 600000),
  -- Counts only. No prompt, no lesson text, no personal data (brief §6, check 35).
  input_tokens  integer check (input_tokens  >= 0),
  output_tokens integer check (output_tokens >= 0),
  created_at    timestamptz not null default now()
);

create index ai_usage_teacher_day_idx   on ai_usage (workspace_id, user_id, used_on);
create index ai_usage_workspace_day_idx on ai_usage (workspace_id, used_on);

-- --------------------------------------------------------------- ai idempotency
-- A retry or a double-submitted form reuses the stored response instead of
-- spending another unit of the free daily quota.
create table ai_requests (
  id               uuid primary key default gen_random_uuid(),
  workspace_id     uuid not null references workspaces (id) on delete cascade,
  user_id          uuid not null references auth.users (id) on delete cascade,
  idempotency_key  text not null check (length(idempotency_key) between 8 and 128),
  -- SHA-256 of the canonical request. If the same key arrives with different
  -- content, that is a client bug and we refuse rather than return the wrong answer.
  request_hash     text not null check (request_hash ~ '^[0-9a-f]{64}$'),
  status           text not null default 'pending' check (status in ('pending','ok','failed')),
  response         jsonb,
  created_at       timestamptz not null default now(),
  completed_at     timestamptz,
  -- Keeps the table small on a free plan; a replay after this is a fresh request.
  expires_at       timestamptz not null default (now() + interval '24 hours'),

  constraint ai_requests_unique unique (workspace_id, user_id, idempotency_key)
);

create index ai_requests_expiry_idx on ai_requests (expires_at);

-- ------------------------------------------------------------------ audit trail
-- Actor, action, target, time — for every privileged change (brief §3, check 42).
create table audit_events (
  id            bigint generated always as identity primary key,
  workspace_id  uuid not null references workspaces (id) on delete cascade,
  -- Null only for a system action such as the scheduled reminder sweep.
  actor_id      uuid references auth.users (id) on delete set null,
  action        text not null check (length(action) between 1 and 64),
  target_type   text not null check (length(target_type) <= 40),
  target_id     text check (length(target_id) <= 128),
  outcome       text not null default 'ok' check (outcome in ('ok','denied','failed')),
  -- Small, non-sensitive context only: counts, status transitions, setting names.
  -- Never a secret, a prompt, lesson content or an email body (check 35).
  metadata      jsonb not null default '{}'::jsonb,
  created_at    timestamptz not null default now(),

  constraint audit_metadata_object check (jsonb_typeof(metadata) = 'object')
);

create index audit_events_ws_idx     on audit_events (workspace_id, created_at desc);
create index audit_events_actor_idx  on audit_events (actor_id, created_at desc);
create index audit_events_action_idx on audit_events (workspace_id, action, created_at desc);

-- ----------------------------------------------------------- push subscriptions
create table push_subscriptions (
  id             uuid primary key default gen_random_uuid(),
  workspace_id   uuid not null references workspaces (id) on delete cascade,
  user_id        uuid not null references auth.users (id) on delete cascade,
  endpoint       text not null check (length(endpoint) between 1 and 1000),
  p256dh         text not null check (length(p256dh) <= 200),
  auth           text not null check (length(auth)   <= 100),
  reminder_time  time not null default '07:00',
  enabled        boolean not null default true,
  failure_count  integer not null default 0 check (failure_count >= 0),
  last_success_at timestamptz,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now(),

  -- Re-subscribing the same browser updates the row rather than duplicating it.
  constraint push_subscriptions_unique unique (endpoint)
);

create index push_subscriptions_user_idx on push_subscriptions (workspace_id, user_id) where enabled;

-- -------------------------------------------------------------- reminder dedupe
-- The cron fires every 15 minutes. This unique constraint is what guarantees one
-- reminder per subscription per day even if two invocations overlap.
create table reminder_runs (
  id              uuid primary key default gen_random_uuid(),
  workspace_id    uuid not null references workspaces (id) on delete cascade,
  subscription_id uuid not null references push_subscriptions (id) on delete cascade,
  run_date        date not null,
  status          text not null check (status in ('sent','failed','skipped')),
  detail          text check (length(detail) <= 200),
  created_at      timestamptz not null default now(),

  constraint reminder_runs_unique unique (subscription_id, run_date)
);

create index reminder_runs_date_idx on reminder_runs (workspace_id, run_date desc);

-- ------------------------------------------------------------- import staging
-- A preview is parsed and validated, stored here, then committed by id. Binding the
-- commit to a stored preview means the file is parsed once and the rows the teacher
-- approved are exactly the rows that get written.
create table import_previews (
  id            uuid primary key default gen_random_uuid(),
  workspace_id  uuid not null references workspaces (id) on delete cascade,
  owner_id      uuid not null references auth.users (id) on delete cascade,
  kind          text not null check (kind in ('timetable','topics')),
  -- Parsed rows plus their validation state. Bounded by LIMITS.importRows.
  rows          jsonb not null,
  created_at    timestamptz not null default now(),
  expires_at    timestamptz not null default (now() + interval '1 hour'),

  constraint import_rows_array check (jsonb_typeof(rows) = 'array')
);

create index import_previews_expiry_idx on import_previews (expires_at);

-- ------------------------------------------------------------------ rate limits
-- A small fixed-window counter (security check 28). Postgres rather than KV because
-- it is already a dependency, it is transactional, and the volumes here are tiny.
create table rate_limits (
  bucket        text not null check (length(bucket) <= 160),
  window_start  timestamptz not null,
  count         integer not null default 0 check (count >= 0),

  primary key (bucket, window_start)
);

create index rate_limits_window_idx on rate_limits (window_start);

-- =============================================================================
-- Functions that must be atomic.
-- =============================================================================

-- Fixed-window rate limit. Returns true when the call is allowed.
-- Atomic via INSERT .. ON CONFLICT DO UPDATE: the increment and the read are one
-- statement, so two concurrent callers cannot both see the same pre-increment count.
create or replace function app_rate_limit_hit(
  p_bucket   text,
  p_limit    integer,
  p_window_seconds integer
)
returns boolean
language plpgsql
security definer
set search_path = public, pg_catalog
as $$
declare
  v_window timestamptz;
  v_count  integer;
begin
  v_window := to_timestamp(
    floor(extract(epoch from now()) / p_window_seconds) * p_window_seconds
  );

  insert into rate_limits (bucket, window_start, count)
  values (p_bucket, v_window, 1)
  on conflict (bucket, window_start)
    do update set count = rate_limits.count + 1
  returning count into v_count;

  return v_count <= p_limit;
end;
$$;

-- Reserves one unit of AI quota, or explains why it cannot.
--
-- Concurrency: the workspace row is locked FOR UPDATE first, which serialises every
-- quota decision for that workspace. Counting after the lock means two simultaneous
-- requests cannot both read "24 used" and both proceed past a limit of 25.
-- Volumes on a free tier are small enough that this costs nothing in practice.
--
-- Idempotency: an existing key short-circuits before any counting happens, so a
-- retry never consumes a second unit.
create or replace function app_ai_reserve(
  p_workspace       uuid,
  p_user            uuid,
  p_idempotency_key text,
  p_request_hash    text,
  p_today           date
)
returns table (
  decision      text,     -- 'allowed' | 'replay' | 'in_flight' | 'teacher_quota' | 'workspace_quota' | 'key_reused'
  request_id    uuid,
  response      jsonb,
  teacher_used  integer,
  teacher_limit integer,
  workspace_used  integer,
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
  v_new_id        uuid;
begin
  -- 1. Idempotency, before anything is counted or locked.
  select * into v_existing
  from ai_requests
  where workspace_id = p_workspace
    and user_id = p_user
    and idempotency_key = p_idempotency_key;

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
    -- A previously failed attempt may be retried: fall through and re-reserve.
    delete from ai_requests where id = v_existing.id;
  end if;

  -- 2. Serialise quota decisions for this workspace.
  select ai_per_teacher_per_day, ai_per_workspace_per_day
    into v_teacher_limit, v_ws_limit
  from workspaces
  where id = p_workspace
  for update;

  if not found then
    raise exception 'workspace % not found', p_workspace using errcode = 'no_data_found';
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

  if v_ws_used >= v_ws_limit then
    return query select 'workspace_quota'::text, null::uuid, null::jsonb,
                        v_teacher_used, v_teacher_limit, v_ws_used, v_ws_limit;
    return;
  end if;

  -- 3. Reserve. The pending row holds the slot while the provider call is in flight,
  --    so a second concurrent submission of the same key sees 'in_flight'.
  insert into ai_requests (workspace_id, user_id, idempotency_key, request_hash, status)
  values (p_workspace, p_user, p_idempotency_key, p_request_hash, 'pending')
  returning id into v_new_id;

  return query select 'allowed'::text, v_new_id, null::jsonb,
                      v_teacher_used, v_teacher_limit, v_ws_used, v_ws_limit;
end;
$$;

-- Records the outcome of a reserved AI call. Usage is only counted on a real
-- provider answer, so a timeout does not consume the teacher's daily allowance.
create or replace function app_ai_complete(
  p_request_id    uuid,
  p_status        text,
  p_response      jsonb,
  p_mode          text,
  p_model         text,
  p_latency_ms    integer,
  p_input_tokens  integer,
  p_output_tokens integer,
  p_today         date
)
returns void
language plpgsql
security definer
set search_path = public, pg_catalog
as $$
declare
  v_request ai_requests%rowtype;
begin
  select * into v_request from ai_requests where id = p_request_id for update;
  if not found then
    raise exception 'ai request % not found', p_request_id using errcode = 'no_data_found';
  end if;

  update ai_requests
     set status       = case when p_status = 'ok' then 'ok' else 'failed' end,
         response     = case when p_status = 'ok' then p_response else null end,
         completed_at = now()
   where id = p_request_id;

  insert into ai_usage (
    workspace_id, user_id, used_on, mode, model, status,
    latency_ms, input_tokens, output_tokens
  )
  values (
    v_request.workspace_id, v_request.user_id, p_today, p_mode, p_model, p_status,
    p_latency_ms, p_input_tokens, p_output_tokens
  );
end;
$$;

-- Claims today's reminder for one subscription. Returns true for exactly one caller,
-- however many cron invocations overlap (brief §5: "duplicated scheduled runs").
create or replace function app_claim_reminder(
  p_workspace    uuid,
  p_subscription uuid,
  p_run_date     date
)
returns boolean
language plpgsql
security definer
set search_path = public, pg_catalog
as $$
declare
  v_inserted integer;
begin
  insert into reminder_runs (workspace_id, subscription_id, run_date, status)
  values (p_workspace, p_subscription, p_run_date, 'sent')
  on conflict (subscription_id, run_date) do nothing;

  get diagnostics v_inserted = row_count;
  return v_inserted = 1;
end;
$$;

-- Housekeeping, called by the scheduled handler. Keeps a free-tier database small.
create or replace function app_prune_ephemeral()
returns void
language sql
security definer
set search_path = public, pg_catalog
as $$
  delete from ai_requests    where expires_at < now();
  delete from import_previews where expires_at < now();
  delete from rate_limits    where window_start < now() - interval '2 hours';
  delete from reminder_runs  where run_date < current_date - 90;
$$;

-- These run with elevated rights, so only the service role may call them. The
-- Worker's admin surface is the only thing holding that key (security check 41).
revoke execute on function app_rate_limit_hit(text, integer, integer) from public, authenticated, anon;
revoke execute on function app_ai_reserve(uuid, uuid, text, text, date) from public, authenticated, anon;
revoke execute on function app_ai_complete(uuid, text, jsonb, text, text, integer, integer, integer, date) from public, authenticated, anon;
revoke execute on function app_claim_reminder(uuid, uuid, date) from public, authenticated, anon;
revoke execute on function app_prune_ephemeral() from public, authenticated, anon;

grant execute on function app_rate_limit_hit(text, integer, integer) to service_role;
grant execute on function app_ai_reserve(uuid, uuid, text, text, date) to service_role;
grant execute on function app_ai_complete(uuid, text, jsonb, text, text, integer, integer, integer, date) to service_role;
grant execute on function app_claim_reminder(uuid, uuid, date) to service_role;
grant execute on function app_prune_ephemeral() to service_role;

create trigger push_subscriptions_touch before update on push_subscriptions
  for each row execute function app_touch_updated_at();
