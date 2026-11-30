-- 0022: a Super Admin can SEE a teacher's private subject, but still cannot write it.
--
-- WHY. A private subject is a teacher's own invention — "Robotics Club",
-- "Olympiad Maths". The Super Admin runs the school and needs to be able to
-- answer "what is actually being taught here", which until now they could not:
-- `subjects_select` (0006) returned a private subject only to its owner, so the
-- catalogue the Super Admin maintained was the only thing they could see.
--
-- This is a deliberate decision about privacy, not an oversight being fixed. It
-- is the school owner's call, and it is narrow in three ways:
--
--   1. READ ONLY. Insert, update and delete still require `owner_id =
--      auth.uid()` (0006's `subjects_insert_own` / `_update_own` / `_delete_own`)
--      or, for the shared catalogue, `subjects_admin_all`. A Super Admin cannot
--      rename, recolour, archive or delete a teacher's private subject. If that
--      is ever wanted it should be a separate, audited route, the way
--      0017 argued when it DROPPED a write path that existed only outside the API.
--   2. Super Admin only, not `app_is_admin`. An administrator handles the office
--      timetable; seeing what every teacher privately invented is the owner's
--      business.
--   3. Subjects only. It says nothing about lessons, quizzes, topics or class
--      logs, which remain owner-scoped.
--
-- THE TRAP THIS MIGRATION WALKS INTO, AND HOW IT IS HANDLED.
--
-- This project has been bitten five times by "a widened read over an unwidened
-- query": `loadTeachingDays`, `GET /api/slots`, `GET /api/classes`,
-- `POST /api/exceptions` and the timetable export. Every one was a policy that
-- began returning more rows while the query above it still assumed it returned
-- the caller's own.
--
-- `GET /api/subjects` is exactly that shape. Its comment says, truthfully:
--
--     "RLS already restricts this to shared entries plus the caller's own
--      private ones, so no visibility filter is needed here."
--
-- The moment this policy ships, that sentence is false, and the Super Admin's
-- own Planner, Syllabus, Assistant and After-class pickers would list every
-- teacher's private subjects as choices they cannot teach. So the route is
-- changed in the SAME commit to filter explicitly — shared-or-mine by default,
-- and everything only when `?scope=all` is asked for. The policy widens what is
-- POSSIBLE to read; the route decides what is read.

drop policy if exists subjects_select on subjects;

create policy subjects_select on subjects for select to authenticated
  using (
    app_is_active_member(workspace_id)
    and (
      visibility = 'shared'
      or owner_id = auth.uid()
      -- The widening. Read only: no other subjects policy mentions
      -- app_is_super_admin except `subjects_admin_all`, which is pinned to
      -- `visibility = 'shared'` in both USING and WITH CHECK.
      or app_is_super_admin(workspace_id)
    )
  );
