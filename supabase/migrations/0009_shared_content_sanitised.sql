-- 0009_shared_content_sanitised.sql — sharing must not hand over answer keys or
-- teacher notes, and must do so at the layer that actually enforces access.
--
-- THE DEFECT
--
-- `lessons_select_shared` and `quizzes_select_shared` granted SELECT on the
-- whole row to any active member once a resource was shared. `lessons.body`
-- contains the `assessment` and `teacher_notes` sections; `quizzes.body`
-- contains every answer. So sharing a lesson handed over the answer key.
--
-- A route-level `owner_id` filter does NOT fix this. `GET /api/config` gives the
-- browser the Supabase URL and anon key — it must, because the client talks to
-- Supabase Auth directly — so a teacher can query PostgREST themselves and read
-- whatever RLS allows. ADR-002 is explicit that the database is the boundary and
-- the API is defence in depth; fixing this only in the handler inverted that.
--
-- Column-level privileges cannot express it either: they are per-role, not
-- per-row, so revoking SELECT on `body` would also stop the OWNER editing.
--
-- THE FIX
--
-- Remove the row-level share policies, and expose shared content through
-- SECURITY DEFINER functions that return a SANITISED copy. The sanitisation
-- happens inside the database, so a direct PostgREST call gets the same
-- redacted payload the API returns. The owner keeps full access through the
-- ordinary owner policies, which are untouched.

-- ---------------------------------------------------------------- remove
drop policy if exists lessons_select_shared on lessons;
drop policy if exists quizzes_select_shared on quizzes;

-- ------------------------------------------------------------- shared lesson
--
-- Returns the lesson with every teacher-only section removed. The removed set
-- mirrors `SECTION_SPECS[kind].teacherOnly` in shared/lesson.ts, which is what
-- shared/present.ts uses to build the projector payload. Both lists must change
-- together; tests/integration/rls.test.ts asserts the redaction here.
create or replace function app_shared_lesson(p_lesson uuid)
returns table (
  id          uuid,
  title       text,
  subject_id  uuid,
  body        jsonb,
  shared_by   uuid,
  updated_at  timestamptz
)
language sql
stable
security definer
set search_path = public, pg_catalog
as $$
  select
    l.id,
    l.title,
    l.subject_id,
    -- Strip the teacher-only sections, then drop the provenance fields a
    -- colleague has no use for and which can name the owner's own material.
    jsonb_set(
      l.body - 'assumptions',
      '{sections}',
      (l.body -> 'sections') - 'assessment' - 'teacher_notes'
    ) as body,
    l.owner_id as shared_by,
    l.updated_at
  from lessons l
  join resources r       on r.lesson_id = l.id and r.workspace_id = l.workspace_id
  join resource_shares s on s.resource_id = r.id
  where l.id = p_lesson
    and app_is_active_member(l.workspace_id)
  limit 1;
$$;

-- --------------------------------------------------------------- shared quiz
--
-- Returns the quiz with the `answer` object removed from every question. A
-- colleague can see the questions and choices; the key stays with the owner,
-- who reaches it through the owner-only `/api/quizzes/:id/answers` route.
create or replace function app_shared_quiz(p_quiz uuid)
returns table (
  id          uuid,
  title       text,
  subject_id  uuid,
  body        jsonb,
  shared_by   uuid,
  updated_at  timestamptz
)
language sql
stable
security definer
set search_path = public, pg_catalog
as $$
  select
    q.id,
    q.title,
    q.subject_id,
    jsonb_set(
      q.body,
      '{questions}',
      coalesce(
        (
          select jsonb_agg(question - 'answer' order by ordinality)
          from jsonb_array_elements(q.body -> 'questions')
               with ordinality as t(question, ordinality)
        ),
        '[]'::jsonb
      )
    ) as body,
    q.owner_id as shared_by,
    q.updated_at
  from quizzes q
  join resources r       on r.quiz_id = q.id and r.workspace_id = q.workspace_id
  join resource_shares s on s.resource_id = r.id
  where q.id = p_quiz
    and app_is_active_member(q.workspace_id)
  limit 1;
$$;

revoke execute on function app_shared_lesson(uuid) from public, anon;
revoke execute on function app_shared_quiz(uuid)   from public, anon;
grant  execute on function app_shared_lesson(uuid) to authenticated;
grant  execute on function app_shared_quiz(uuid)   to authenticated;

-- ============================================================================
-- Sharing someone else's work
--
-- The generated `resources_insert_own` policy checked only that the new row's
-- `owner_id` was the caller. It never checked that the `lesson_id` or `quiz_id`
-- the row points AT belongs to them. A teacher who learned a colleague's lesson
-- id could therefore insert a resource referencing it, share that resource, and
-- publish their colleague's lesson to the whole school.
--
-- The Worker's publish route does check ownership, but — as above — the route is
-- not the boundary.
-- ============================================================================
drop policy if exists resources_insert_own on resources;

create policy resources_insert_own on resources for insert to authenticated
  with check (
    app_is_active_member(workspace_id)
    and owner_id = auth.uid()
    -- A referenced lesson or quiz must be the caller's own.
    and (
      lesson_id is null
      or exists (
        select 1 from lessons l
        where l.id = lesson_id and l.owner_id = auth.uid() and l.workspace_id = workspace_id
      )
    )
    and (
      quiz_id is null
      or exists (
        select 1 from quizzes q
        where q.id = quiz_id and q.owner_id = auth.uid() and q.workspace_id = workspace_id
      )
    )
    and (
      attachment_id is null
      or exists (
        select 1 from attachments a
        where a.id = attachment_id and a.owner_id = auth.uid() and a.workspace_id = workspace_id
      )
    )
  );

-- The same check on update, so a resource cannot be repointed at a colleague's
-- lesson after it has been created.
drop policy if exists resources_update_own on resources;

create policy resources_update_own on resources for update to authenticated
  using (app_is_active_member(workspace_id) and owner_id = auth.uid())
  with check (
    app_is_active_member(workspace_id)
    and owner_id = auth.uid()
    and (
      lesson_id is null
      or exists (
        select 1 from lessons l
        where l.id = lesson_id and l.owner_id = auth.uid() and l.workspace_id = workspace_id
      )
    )
    and (
      quiz_id is null
      or exists (
        select 1 from quizzes q
        where q.id = quiz_id and q.owner_id = auth.uid() and q.workspace_id = workspace_id
      )
    )
    -- The insert policy checks this too. Omitting it here would let a resource
    -- be created as a link and then repointed at a colleague's attachment.
    and (
      attachment_id is null
      or exists (
        select 1 from attachments a
        where a.id = attachment_id and a.owner_id = auth.uid() and a.workspace_id = workspace_id
      )
    )
  );

-- `attachment_id` had no foreign key, so a 'file' resource could outlive the
-- object it names. Added now that the ownership check above depends on the row
-- actually existing.
alter table resources
  add constraint resources_attachment_fk
  foreign key (attachment_id) references attachments (id) on delete cascade;
