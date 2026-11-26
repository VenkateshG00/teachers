-- 0008_invitation_claim.sql — let an invitation be claimed by an account that
-- already exists.
--
-- The defect this fixes:
--
-- `app_handle_new_user` claims a pending invitation, but it is attached to
-- INSERT on `auth.users`. If the invited address already has an account — the
-- teacher signed in once before being invited, or the admin created the user
-- while setting things up — that trigger has already fired and will never fire
-- again. The membership stays `invited` with a null `user_id` forever, and the
-- teacher is shown "No workspace found" with no way forward.
--
-- The client cannot work around it either: `signInWithOtp` is called with
-- `shouldCreateUser: false` because public registration is disabled, so there
-- is no self-service path at all. The only repair was manual SQL.
--
-- The fix is a SECURITY DEFINER function the authenticated user may call for
-- THEMSELVES only. It claims an invitation whose email matches their own
-- verified address. It cannot be used to join a workspace one was not invited
-- to, because the match is on an outstanding invitation for that exact address.

create or replace function app_claim_invitation()
returns table (claimed boolean, workspace_id uuid)
language plpgsql
security definer
set search_path = public, pg_catalog
as $$
declare
  v_user  uuid := auth.uid();
  v_email text;
  v_row   memberships%rowtype;
begin
  if v_user is null then
    return query select false, null::uuid;
    return;
  end if;

  -- The address comes from auth.users, never from the caller, so a user cannot
  -- claim an invitation addressed to somebody else.
  select lower(u.email) into v_email from auth.users u where u.id = v_user;
  if v_email is null then
    return query select false, null::uuid;
    return;
  end if;

  -- Already a member: nothing to claim, and report the workspace so the caller
  -- can simply continue.
  select * into v_row
  from memberships m
  where m.user_id = v_user
  limit 1;

  if found then
    return query select false, v_row.workspace_id;
    return;
  end if;

  -- An outstanding invitation for this exact address.
  update memberships
     set user_id       = v_user,
         status        = 'active',
         activated_at  = now(),
         invited_email = null
   where invited_email = v_email
     and user_id is null
     and status = 'invited'
  returning * into v_row;

  if not found then
    return query select false, null::uuid;
    return;
  end if;

  insert into profiles (id, display_name)
  values (v_user, '')
  on conflict (id) do nothing;

  return query select true, v_row.workspace_id;
end;
$$;

-- An authenticated user may call this for themselves. It reads auth.uid()
-- internally and takes no arguments, so there is nothing to tamper with.
revoke execute on function app_claim_invitation() from public, anon;
grant  execute on function app_claim_invitation() to authenticated;

-- The original trigger stays: it is still the fast path for the common case
-- where the account is created BY the invitation. This function covers the
-- case the trigger structurally cannot.
