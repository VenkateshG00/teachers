-- 0027: let the Worker find out whether the caller has MFA enrolled.
--
-- `mfa_required` has existed in `shared/errors.ts` since the first build, with
-- a user-facing message -- "Confirm your identity to make this change." -- and
-- NOTHING anywhere throws it. There is no `aal2` check in the Worker at all.
-- SECURITY.md documents privileged-action MFA as an enrollment step, so the
-- feature reads as implemented and is not. That is worse than an absent
-- feature, because it is believed.
--
-- WHY THE ENFORCEMENT CANNOT SIMPLY REQUIRE aal2.
--
-- The hosted project has TOTP enroll and verify ENABLED and **zero factors
-- actually enrolled**. A guard that required `aal = aal2` on privileged
-- actions would, the moment it shipped, lock the owner out of their own
-- administration area with no way back through the application -- the one
-- account that could re-enable anything.
--
-- So the rule is: **if you have enrolled MFA, privileged actions require it.**
-- No factor, no requirement. The protection switches itself on the moment the
-- owner enrols and can never precede it. There is no setting to forget, and no
-- state in which the application is locked.
--
-- WHY A FUNCTION AND NOT A DIRECT READ.
--
-- `auth.mfa_factors` lives in the `auth` schema, which PostgREST does not
-- expose, so neither the user client nor the service client can select from it.
-- The alternatives were the Auth Admin API (`GET /auth/v1/admin/users/:id`,
-- which needs the service-role key and returns the whole user record for a
-- single boolean) or this: a definer-rights function that answers exactly one
-- question about the CALLER and nothing about anybody else.
--
-- It takes no argument on purpose. A `p_user uuid` parameter would let any
-- authenticated caller ask whether a COLLEAGUE has MFA enrolled, which is a
-- small but real disclosure about another person's account security.

-- PORTABILITY. The test harness runs these migrations against PGlite, whose
-- `auth` schema is a stub with no `mfa_factors` table, so a function whose body
-- names that table fails to create there. The first version of this file did,
-- and it took the whole test suite down -- the same mistake as an earlier
-- attempt at 0025, which needed `btree_gist`.
--
-- A migration that applies to the hosted project and fails in the tests is the
-- worst of both: the tests are the only thing that checks these policies, and
-- production and test must run the same SQL. So the body is chosen at install
-- time. Where `auth.mfa_factors` is absent the function answers `false`, which
-- is the correct answer for a database that cannot hold a second factor.

do $$
begin
  if exists (
    select 1 from information_schema.tables
    where table_schema = 'auth' and table_name = 'mfa_factors'
  ) then
    execute $fn$
      create or replace function app_caller_has_mfa()
      returns boolean
      language sql
      security definer
      stable
      set search_path = auth, pg_catalog
      as $body$
        select exists (
          select 1 from auth.mfa_factors f
          where f.user_id = auth.uid() and f.status = 'verified'
        );
      $body$;
    $fn$;
  else
    execute $fn$
      create or replace function app_caller_has_mfa()
      returns boolean
      language sql
      immutable
      set search_path = pg_catalog
      as $body$ select false $body$;
    $fn$;
  end if;
end;
$$;

-- `authenticated` only: an anonymous caller has no uid and no business asking.
revoke all on function app_caller_has_mfa() from public;
grant execute on function app_caller_has_mfa() to authenticated;

comment on function app_caller_has_mfa() is
  'True when the calling user has a verified MFA factor. Used by the Worker to require aal2 for privileged actions ONLY for accounts that have enrolled, so enforcement cannot lock out an account that has not. Answers false where auth.mfa_factors does not exist.';
