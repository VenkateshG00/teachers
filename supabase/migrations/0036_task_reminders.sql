-- 0036_task_reminders.sql — a one-shot reminder a teacher can put on a single
-- task, delivered by the same push machinery the morning reminder already
-- uses (migration 0005), not a second notification system.
--
-- TWO COLUMNS, NOT A NEW TABLE. `remind_at` is when it should fire;
-- `reminder_sent_at` is when it did. The scheduled sweep claims a task by
-- setting `reminder_sent_at` in one UPDATE guarded by `is null`, which is
-- exactly `app_claim_reminder`'s dedupe trick (0005) applied with an UPDATE
-- instead of an INSERT -- here there is no (subscription, date) pair to be
-- unique on, because this fires once ever, not once a day.
--
-- WHY NO TIME WINDOW, UNLIKE THE MORNING REMINDER. `runReminderSweep`'s daily
-- reminder deliberately lets a missed window wait for tomorrow rather than
-- firing late (see worker/scheduled.ts) -- there is always a tomorrow. A task
-- reminder has no such fallback: if the tick that should have caught it was
-- skipped or the Worker was mid-deploy, firing it a few minutes late is the
-- right failure, not firing it never. `app_claim_task_reminder` therefore
-- claims anything due, however overdue.

alter table tasks
  add column remind_at timestamptz,
  add column reminder_sent_at timestamptz;

comment on column tasks.remind_at is
  'When to push a one-shot reminder for this task. Null means no reminder is set.';
comment on column tasks.reminder_sent_at is
  'Set by app_claim_task_reminder the moment the sweep claims this task. Never written by a client -- see shared/api.ts, remindAt is settable, this is not.';

-- A teacher looks at this task once in a while; the sweep scans every
-- workspace's due reminders every 15 minutes, so the scan needs the index,
-- not the teacher's own lookup.
create index tasks_due_reminder_idx on tasks (remind_at)
  where remind_at is not null and reminder_sent_at is null and not completed;

-- Claims a task's reminder for sending. Returns true for exactly one caller,
-- however many cron invocations overlap, same guarantee `app_claim_reminder`
-- gives the morning reminder (0005) and for the same reason: the 15-minute
-- cron can retry or overlap a slow tick.
create or replace function app_claim_task_reminder(p_task uuid)
returns boolean
language plpgsql
security definer
set search_path = public, pg_catalog
as $$
declare
  v_updated integer;
begin
  update tasks
  set reminder_sent_at = now()
  where id = p_task
    and remind_at is not null
    and remind_at <= now()
    and reminder_sent_at is null
    and not completed;

  get diagnostics v_updated = row_count;
  return v_updated = 1;
end;
$$;

-- Elevated rights -- it claims across every workspace's tasks, not just the
-- caller's own -- so only the service role may call it, same restriction as
-- app_claim_reminder (0005).
revoke execute on function app_claim_task_reminder(uuid) from public, authenticated, anon;
grant execute on function app_claim_task_reminder(uuid) to service_role;
