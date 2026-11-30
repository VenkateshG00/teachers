-- 0011_claim_requires_confirmed_email.sql — require a confirmed address before
-- an invitation can be claimed.
--
-- The hole this closes:
--
-- `app_claim_invitation` (0008) matches an outstanding invitation on the
-- caller's address from `auth.users`, and its comment called that address
-- "verified". It never checked. The address is whatever the account carries.
--
-- That is only safe while nobody can create an account for an address they do
-- not control. The deployed Supabase project was found with BOTH
-- `disable_signup = false` and `mailer_autoconfirm = true`, and the anon key is
-- public by design (`GET /api/config`). So the chain was:
--
--   1. attacker reads the anon key from /api/config
--   2. POST /auth/v1/signup as teacher@school.example — a pending invitation
--   3. autoconfirm marks the address confirmed with no proof of the inbox
--   4. POST /api/claim-invitation -> active membership in the workspace
--
-- Step 4 is the only step this file can reach. A teacher's membership grants
-- lessons, quizzes WITH their answer keys, and class results, so the invited
-- addresses of a school — which are often guessable — were the whole secret.
--
-- The decisive fix is the operator one: turn OFF "Allow new users to sign up",
-- which the design has always assumed (`src/lib/auth.ts` passes
-- `shouldCreateUser: false`, and SECURITY.md records it as an operator duty).
-- Invitations do not depend on that setting, because
-- `POST /api/admin/invites` creates the account through the service-role
-- `/auth/v1/invite` endpoint.
--
-- This check is defence in depth, and its limit should be stated plainly: while
-- `mailer_autoconfirm` is true, a self-signup is confirmed on creation, so the
-- check does not stop the chain above on its own. It stops the same attack the
-- moment autoconfirm is off, and it makes the function's own comment true
-- rather than aspirational. Both settings are the operator's to set; this is
-- the part that lives in the database and cannot drift.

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
  -- claim an invitation addressed to somebody else. `email_confirmed_at` is now
  -- required as well: an unconfirmed address is an unproven claim to an inbox,
  -- and claiming an invitation is exactly the moment that distinction matters.
  select lower(u.email) into v_email
  from auth.users u
  where u.id = v_user
    and u.email_confirmed_at is not null;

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
