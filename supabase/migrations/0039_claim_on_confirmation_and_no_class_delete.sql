-- 0039_claim_on_confirmation_and_no_class_delete.sql — a class cannot be
-- hard-deleted from a user session, and an invitation is claimed only once the
-- address is confirmed.

-- ------------------------------------------------------------------ classes
--
-- THE DEFECT. `classes_admin_write` (0019) and `classes_delete_own` (0006) both
-- admit DELETE, and class_logs, quiz_results, schedule_slots and extra_periods
-- all cascade from `classes`. The application only ever archives, but the
-- browser holds the anon key and can call PostgREST directly, so one request
-- destroyed a class's whole record.
--
-- The privilege is removed rather than a policy changed: it covers every policy,
-- including ones added later. The scripts that connect as the table owner (the
-- restore) and the service role are unaffected, as are foreign-key cascades.
--
-- Subjects need no such change: every table holding a record references them
-- ON DELETE RESTRICT.
revoke delete, truncate on public.classes from authenticated, anon;

-- -------------------------------------------------------------- invitations
--
-- THE DEFECT. `app_handle_new_user` (0001) claimed an invitation on any INSERT
-- into auth.users. The invitation email creates that row before anyone has
-- opened it, so an invitee showed as active at once, a mistyped invitation
-- could no longer be revoked, and with public signup open a stranger could take
-- the membership. 0011 added the confirmation test to `app_claim_invitation`
-- only; this adds it to the trigger.
--
-- The profile is still created on INSERT. Memberships already claimed are not
-- touched.
create or replace function app_handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = public, pg_catalog
as $$
begin
  if tg_op = 'INSERT' then
    insert into profiles (id, display_name)
    values (new.id, coalesce(new.raw_user_meta_data ->> 'display_name', ''))
    on conflict (id) do nothing;
  end if;

  if new.email_confirmed_at is null then
    return new;
  end if;

  update memberships m
     set user_id       = new.id,
         status        = 'active',
         activated_at  = now(),
         invited_email = null
   where m.invited_email = lower(new.email)
     and m.user_id is null
     and m.status = 'invited'
     -- A second invitation for someone who is already a member would break
     -- memberships_unique_user and so fail the confirmation itself.
     and not exists (
       select 1 from memberships mine
       where mine.workspace_id = m.workspace_id
         and mine.user_id = new.id
     );

  return new;
end;
$$;

-- Fires when the emailed link, a recovery or an administrator confirms the
-- address. Supabase creates a pre-confirmed account the same way: an insert,
-- then an update of this column.
drop trigger if exists on_auth_user_confirmed on auth.users;
create trigger on_auth_user_confirmed
  after update of email_confirmed_at on auth.users
  for each row
  when (old.email_confirmed_at is null and new.email_confirmed_at is not null)
  execute function app_handle_new_user();
