-- 0016_claim_is_not_reassignment.sql — let an invited teacher claim their place.
--
-- The guard added in 0015 blocked any change to `memberships.user_id` from a
-- user session, to stop a membership being forged onto another account. It was
-- too broad, and `tests/integration/rls.test.ts` caught it immediately: three
-- invitation tests failed with "a membership cannot be reassigned".
--
-- An invitation is a membership row with `user_id = NULL` and
-- `status = 'invited'`. Claiming it means setting `user_id` for the first time,
-- which `app_claim_invitation` does on the teacher's own behalf — so the guard
-- was refusing the one legitimate write to that column, and a teacher invited
-- to the school could never get in.
--
-- The distinction the guard should have made is between CLAIMING an unassigned
-- membership and MOVING an assigned one:
--
--   NULL -> a user    is a claim, and `app_claim_invitation` already proves the
--                     caller owns the invited address (it reads the address from
--                     auth.users, never from the caller, and requires it to be
--                     confirmed — migration 0011).
--   user -> user      is forgery. Still refused.
--
-- Worth recording: this is the second time today that a guard written to close a
-- real hole broke a real path, and both times the integration suite against the
-- actual migrations is what found it rather than review.

create or replace function app_guard_membership_identity()
returns trigger
language plpgsql
security definer
set search_path = public, pg_catalog
as $$
begin
  -- No user session: the Worker's service-role client, which has already
  -- authorised the caller.
  if auth.uid() is null then
    return new;
  end if;

  if new.role is distinct from old.role then
    if not app_is_super_admin(old.workspace_id) then
      raise exception 'only the workspace owner may change a role'
        using errcode = '42501';
    end if;
  end if;

  -- Claiming an invitation (NULL -> a user) is allowed; the claim function
  -- establishes that the caller owns the invited address. Moving an ASSIGNED
  -- membership to a different user is forgery and stays refused.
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
