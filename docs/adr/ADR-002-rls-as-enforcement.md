# ADR-002: Row Level Security is the enforcement layer

**Status:** Accepted

## Context

The brief is explicit: "Enforce ownership, current membership state, and explicit
sharing in the database and backing APIs. Hiding a button is insufficient." It
also requires a suspended teacher's existing session to stop working.

There are two credible places to enforce access: in the API handlers, or in the
database. Enforcing in handlers alone means every new endpoint is a chance to
forget. Enforcing in the database alone means the API cannot give good errors.

## Decision

Both, with the database as the authority.

- All ordinary data access goes through PostgREST **with the teacher's own JWT**
  (`userClient` in [worker/supabase.ts](../../worker/supabase.ts)), so every query
  is filtered by the policies in
  [supabase/migrations/0006_rls.sql](../../supabase/migrations/0006_rls.sql).
- The service-role key, which bypasses RLS, is confined to membership
  administration, audit writes, quota functions and the scheduled sweep. Each of
  those call sites checks authorisation itself first.
- Every policy includes `app_is_active_member(workspace_id)`, so membership is
  re-evaluated on every statement.

## Consequences

Good:
- A logic bug in a route handler cannot leak another teacher's rows; the database
  returns nothing regardless.
- **Suspension takes effect on the suspended user's next request**, with no session
  invalidation step and no token revocation list, because the policy predicate is
  re-evaluated each time.
- The access model can be read as a single file and tested as a unit. It is, in
  [tests/integration/rls.test.ts](../../tests/integration/rls.test.ts).

Bad:
- A policy violation surfaces as an empty result or a generic error, not a precise
  message, so handlers sometimes perform an extra read to distinguish "missing"
  from "forbidden".
- Policies are harder to debug than application code, and a mistake fails closed
  in ways that look like a bug.
- Every table needs a policy; a new table with RLS enabled and no policy returns
  nothing. That is the correct failure direction, but it is surprising.
