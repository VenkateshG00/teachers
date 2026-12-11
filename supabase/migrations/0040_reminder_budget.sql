-- 0040_reminder_budget.sql — reminders within the Workers free plan's 50
-- subrequests per invocation, and one browser changing hands.
--
-- Claiming and recording one device at a time cost two or three requests per
-- reminder. These do it for a whole tick in one request each.
--
-- Apply this BEFORE deploying the Worker that calls it.

-- Claims several devices' reminders at once. `p_run_dates[i]` is the date that
-- `p_subscriptions[i]` was due. Returns the ids THIS caller won; the unique
-- constraint on (subscription_id, run_date) does the deciding, as it does for
-- app_claim_reminder (0005). The join skips a device deleted since it was read,
-- which would otherwise fail the whole batch on its foreign key.
create or replace function app_claim_reminders(
  p_workspace     uuid,
  p_subscriptions uuid[],
  p_run_dates     date[]
)
returns uuid[]
language sql
security definer
set search_path = public, pg_catalog
as $$
  with won as (
    insert into reminder_runs (workspace_id, subscription_id, run_date, status)
    select p_workspace, s.id, d.run_date, 'sent'
    from unnest(p_subscriptions, p_run_dates) as d(id, run_date)
    join push_subscriptions s on s.id = d.id and s.workspace_id = p_workspace
    on conflict (subscription_id, run_date) do nothing
    returning subscription_id
  )
  select coalesce(array_agg(subscription_id), '{}'::uuid[]) from won;
$$;

-- Records every push attempted in a tick: [{id, ok, expired, status, run_date}].
-- `run_date` is set for a morning reminder and null for a task reminder. A
-- device may appear several times in one tick, so its results are combined
-- first: one outage counts as one failure however many sends it broke.
create or replace function app_record_push_results(p_results jsonb)
returns void
language sql
security definer
set search_path = public, pg_catalog
as $$
  with attempt as (
    select * from jsonb_to_recordset(p_results)
      as r(id uuid, ok boolean, expired boolean, status integer, run_date date)
  ),
  device as (
    select id,
           bool_or(ok) as ok,
           bool_or(expired) as expired,
           bool_or(not ok and not expired)::integer as failures
    from attempt
    group by id
  ),
  subscriptions as (
    update push_subscriptions s set
      last_success_at = case when d.ok then now() else s.last_success_at end,
      failure_count   = case when d.ok then 0 else s.failure_count + d.failures end,
      -- Gone for good on 404/410; retired after ten failing ticks in a row.
      enabled         = s.enabled and not d.expired
                        and (d.ok or s.failure_count + d.failures < 10)
    from device d
    where s.id = d.id
    returning s.id
  )
  update reminder_runs r set status = 'failed', detail = 'status ' || a.status
  from attempt a
  where not a.ok and r.subscription_id = a.id and r.run_date = a.run_date;
$$;

-- A shared browser keeps one push endpoint whoever signs in, and RLS rightly
-- hides the previous account's row from the next one. Whoever can present the
-- endpoint AND both keys holds that browser's subscription, so may remove the
-- other account's row for it. Nothing is returned: this cannot be used to ask
-- whether an endpoint exists.
create or replace function app_release_push_endpoint(
  p_endpoint text,
  p_p256dh   text,
  p_auth     text
)
returns void
language sql
security definer
set search_path = public, pg_catalog
as $$
  delete from push_subscriptions s
  where s.endpoint = p_endpoint
    and s.p256dh = p_p256dh
    and s.auth = p_auth
    and s.user_id <> auth.uid()
    and app_is_active_member(s.workspace_id);
$$;

revoke execute on function app_claim_reminders(uuid, uuid[], date[]) from public, anon, authenticated;
revoke execute on function app_record_push_results(jsonb)            from public, anon, authenticated;
revoke execute on function app_release_push_endpoint(text, text, text) from public, anon;

grant execute on function app_claim_reminders(uuid, uuid[], date[]) to service_role;
grant execute on function app_record_push_results(jsonb)            to service_role;
grant execute on function app_release_push_endpoint(text, text, text) to authenticated;
