-- 0028: the Super Admin can read a teacher's work. An administrator cannot.
--
-- THE DECISION, which is the school owner's and not a technical one:
--
--   * super_admin  -- sees teachers' lessons, results, class logs and syllabus
--   * admin        -- the office/principal: runs the timetable, invitations,
--                     settings and the audit log, and does NOT see teachers' work
--   * teacher      -- their own
--
-- Until now NOBODY could, whatever their role. 0006 generates
-- `lessons_select_own` and friends for the owner-scoped tables and no migration
-- since has widened them: 0017 widened memberships/ai_usage/audit_events, 0019
-- classes/schedule_slots/period_exceptions, 0022 subjects -- and 0022 says in as
-- many words that it "says nothing about lessons". So a term report could only
-- ever report on the account reading it, and a substitute could only open a
-- lesson its author had published to the library.
--
-- WHY `app_is_super_admin` AND NOT `app_is_admin`. Those two were separated in
-- 0014 precisely so that running the school and reading a teacher's work are
-- different powers. `ROLE_DESCRIPTIONS.admin` has always said an administrator
-- "cannot ... see a teacher's lessons"; `GET /api/admin/view-as/:id` contradicted
-- it by requiring only `requireAdmin`. The description is what the owner wants,
-- so that route is narrowed to Super Admin in the same commit.
--
-- READ ONLY. Insert, update and delete stay with the owner on every one of these
-- tables. A Super Admin can see a lesson; they cannot edit, approve, archive or
-- delete one. If that is ever wanted it should be a separate, audited route --
-- the argument 0017 made when it DROPPED a write path that existed only outside
-- the API.
--
-- class_logs are included after some thought. They can hold a teacher's candid
-- note that a lesson went badly, which is the most personal thing in the
-- product. They are also the only record of what was actually taught -- the
-- thing a head needs to answer "was the syllabus covered". The owner has chosen
-- that the head may read them; `docs/SECURITY.md` and `ROLE_DESCRIPTIONS` now
-- say so plainly, because a teacher should never discover this from a surprise.
--
-- ------------------------------------------------------------------ THE TRAP
--
-- This project has been bitten SIX times by "a widened read under an unwidened
-- query": loadTeachingDays, GET /api/slots, GET /api/classes, POST
-- /api/exceptions, the timetable export, and GET /api/subjects when 0022
-- shipped.
--
-- `GET /api/topics`, `GET /api/quiz-results` and `GET /api/class-logs` have NO
-- owner filter at all today -- they rely entirely on these policies returning
-- only the caller's own rows. The moment this migration applies, the Super
-- Admin's own Syllabus screen, Review, Class history and every topic picker
-- would silently fill with forty teachers' rows.
--
-- So all four routes are made explicit in the SAME commit: owner-scoped by
-- default, and school-wide only when `?scope=all` is asked for, which is
-- refused to anyone who is not a Super Admin. The policy widens what is
-- POSSIBLE to read; the route decides what IS read.

create policy lessons_select_super_admin on lessons for select to authenticated
  using (app_is_super_admin(workspace_id));

create policy quiz_results_select_super_admin on quiz_results for select to authenticated
  using (app_is_super_admin(workspace_id));

create policy class_logs_select_super_admin on class_logs for select to authenticated
  using (app_is_super_admin(workspace_id));

create policy syllabus_topics_select_super_admin on syllabus_topics for select to authenticated
  using (app_is_super_admin(workspace_id));

comment on policy class_logs_select_super_admin on class_logs is
  'The school owner may read a teacher class log. Deliberate and documented in ROLE_DESCRIPTIONS and docs/SECURITY.md: a log can hold a candid note, and a teacher should not discover this by surprise. Read only -- writes remain owner-only.';
