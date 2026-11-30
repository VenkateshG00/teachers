-- 0021: a topic's identity, enforced in the database.
--
-- WHY. `syllabus_topics` had no unique constraint, so nothing stopped the same
-- topic being written twice. The application checked for duplicates first, but
-- an application check is a read followed by a write, and two requests that
-- interleave between the two both see "not present" and both insert. A teacher
-- who double-clicks "Add 300 topics" got 600 topics.
--
-- `schedule_slots` has had such a constraint since 0002, and docs/API.md calls
-- it "the real idempotency guarantee" for the timetable importer. The syllabus
-- importer deserves the same guarantee rather than a comment claiming it.
--
-- WHAT COUNTS AS THE SAME TOPIC: the same teacher, the same subject, the same
-- class and unit, and the same title ignoring case. Class and unit are part of
-- the identity deliberately:
--
--   * A teacher who takes Mathematics for class 6 and class 7 teaches
--     "Fractions" to both. Those are two topics, not a duplicate.
--   * "Revision" closes several units of one subject.
--
-- Leaving either out would refuse a teacher's real syllabus.
--
-- `coalesce(class_id, …)` rather than NULLS NOT DISTINCT: a topic may belong to
-- a subject as a whole and carry no class, and in a plain unique index two NULL
-- class ids never collide, which would leave exactly the rows most likely to be
-- re-imported unprotected. The all-zero uuid is a sentinel that cannot be a
-- real `classes.id`, because that column defaults to gen_random_uuid().

create unique index if not exists syllabus_topics_identity_idx
  on syllabus_topics (
    workspace_id,
    owner_id,
    subject_id,
    coalesce(class_id, '00000000-0000-0000-0000-000000000000'::uuid),
    lower(trim(unit)),
    lower(trim(title))
  );
