-- 0038_approval_gates.sql — only approved material reaches a colleague, and a
-- restore brings back only what the same trash took, even after the trash has
-- been emptied.
--
-- THE FIRST DEFECT. `POST /api/resources/publish` refuses anything unapproved,
-- and everything after it assumed that was enough. It is a check at one moment:
-- the owner may later return the lesson or quiz to draft, or archive it, and
-- `app_shared_lesson` / `app_shared_quiz` went on serving it to the school. It
-- was never a boundary either -- the browser holds the anon key and the
-- teacher's token, so a draft can be put in the library through PostgREST with
-- no route in the way.
--
-- THE SECOND DEFECT. `app_restore_item` revived EVERY trashed library entry
-- naming a restored lesson or quiz, including one the owner had removed
-- earlier on purpose, silently sharing it again.
--
-- Status is tested when material is READ, not when it changes. The share is
-- left in place, so approving again brings it back, and no trigger has to keep
-- two tables in step.

-- ------------------------------------------------------- the sanitised reads
--
-- Bodies are unchanged from 0030 apart from the one `status` test in each.
-- `create or replace` keeps the existing privileges; they are restated at the
-- foot of the file so this migration can be read on its own.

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
    and l.status = 'approved'
    and l.deleted_at is null
    and r.deleted_at is null
  limit 1;
$$;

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
    and q.status = 'approved'
    and q.deleted_at is null
    and r.deleted_at is null
  limit 1;
$$;

-- ------------------------------------------------------- the library listing
--
-- The policy has to look at the lesson or quiz, which a colleague cannot read
-- (their rows are owner-only since 0009). A subquery in the policy would run
-- under that colleague's own row-level security and match nothing, hence a
-- `security definer` helper that answers yes or no and nothing else. It repeats
-- the membership test, because inside it RLS is no longer doing so.
--
-- An entry naming neither (a link) has nothing to approve.

create or replace function app_library_material_approved(
  p_workspace uuid,
  p_lesson    uuid,
  p_quiz      uuid
)
returns boolean
language sql
stable
security definer
set search_path = public, pg_catalog
as $$
  select app_is_active_member(p_workspace)
    and (
      p_lesson is null
      or exists (
        select 1 from lessons l
        where l.id = p_lesson and l.workspace_id = p_workspace
          and l.status = 'approved' and l.deleted_at is null
      )
    )
    and (
      p_quiz is null
      or exists (
        select 1 from quizzes q
        where q.id = p_quiz and q.workspace_id = p_workspace
          and q.status = 'approved' and q.deleted_at is null
      )
    );
$$;

-- `resources_select_own` is untouched: the owner still sees every entry.
drop policy resources_select_shared on resources;
create policy resources_select_shared on resources for select to authenticated
  using (
    app_is_active_member(workspace_id)
    and deleted_at is null
    and exists (select 1 from resource_shares s where s.resource_id = resources.id)
    and app_library_material_approved(workspace_id, lesson_id, quiz_id)
  );

-- ------------------------------------------------------------------- restore
--
-- `app_trash_item` stamps the lesson or quiz and its library entries with
-- `now()`, which is the start of the transaction and therefore the same value
-- on all of them. Matching it picks out exactly what that trash took; an entry
-- removed earlier carries an earlier time and stays in the trash. This works
-- for rows already trashed, with no new column and nothing to backfill.
--
-- Otherwise unchanged from 0030.

create or replace function app_restore_item(p_kind text, p_id uuid)
returns text
language plpgsql
volatile
security definer
set search_path = public, pg_catalog
as $$
declare
  v_rows       integer := 0;
  v_trashed_at timestamptz;
begin
  begin
    if p_kind = 'lesson' then
      -- Read before the update below clears it.
      select deleted_at into v_trashed_at from lessons
       where id = p_id and owner_id = auth.uid();
      update lessons set deleted_at = null
       where id = p_id and owner_id = auth.uid() and deleted_at is not null
         and app_is_active_member(workspace_id);
      get diagnostics v_rows = row_count;
      if v_rows = 1 then
        update resources set deleted_at = null
         where lesson_id = p_id and owner_id = auth.uid() and deleted_at = v_trashed_at;
      end if;
    elsif p_kind = 'quiz' then
      select deleted_at into v_trashed_at from quizzes
       where id = p_id and owner_id = auth.uid();
      update quizzes set deleted_at = null
       where id = p_id and owner_id = auth.uid() and deleted_at is not null
         and app_is_active_member(workspace_id);
      get diagnostics v_rows = row_count;
      if v_rows = 1 then
        update resources set deleted_at = null
         where quiz_id = p_id and owner_id = auth.uid() and deleted_at = v_trashed_at;
      end if;
    elsif p_kind = 'topic' then
      update syllabus_topics set deleted_at = null
       where id = p_id and owner_id = auth.uid() and deleted_at is not null
         and app_is_active_member(workspace_id);
      get diagnostics v_rows = row_count;
    elsif p_kind = 'resource' then
      update resources set deleted_at = null
       where id = p_id and owner_id = auth.uid() and deleted_at is not null
         and app_is_active_member(workspace_id);
      get diagnostics v_rows = row_count;
    else
      raise exception 'unknown kind %', p_kind;
    end if;
  exception
    when unique_violation then
      -- The period, or the topic's identity, was reused while this waited.
      return 'slot_taken';
  end;

  if v_rows = 1 then
    return 'restored';
  end if;
  return 'not_found';
end;
$$;

-- --------------------------------------------------------------- emptying
--
-- THE THIRD DEFECT. 0030 back-dated every emptied row to one identical time,
-- which erased the difference the restore above relies on: an entry removed
-- earlier then looked like part of the later trash.
--
-- Rows still inside the window are now squeezed into the few minutes before
-- `retention + 1 day`: their age divided by 1000. Equal times stay equal and
-- different times stay different. Every row is still due at once, and none
-- reaches the forced-purge age (retention + 7 days) any sooner than before.
-- Rows already past the window are left alone, so emptying twice cannot push
-- them towards a forced purge.

create or replace function app_empty_trash(p_kind text default null, p_id uuid default null)
returns integer
language plpgsql
volatile
security definer
set search_path = public, pg_catalog
as $$
declare
  v_total integer := 0;
  v_rows  integer := 0;
  v_live  timestamptz := now() - make_interval(days => app_trash_retention_days());
  v_past  timestamptz := now() - make_interval(days => app_trash_retention_days() + 1);
begin
  if p_kind is null or p_kind = 'lesson' then
    update lessons set deleted_at = v_past - (now() - deleted_at) / 1000
     where owner_id = auth.uid() and deleted_at > v_live
       and app_is_active_member(workspace_id)
       and (p_id is null or id = p_id);
    get diagnostics v_rows = row_count; v_total := v_total + v_rows;
  end if;

  if p_kind is null or p_kind = 'quiz' then
    update quizzes set deleted_at = v_past - (now() - deleted_at) / 1000
     where owner_id = auth.uid() and deleted_at > v_live
       and app_is_active_member(workspace_id)
       and (p_id is null or id = p_id);
    get diagnostics v_rows = row_count; v_total := v_total + v_rows;
  end if;

  if p_kind is null or p_kind = 'topic' then
    update syllabus_topics set deleted_at = v_past - (now() - deleted_at) / 1000
     where owner_id = auth.uid() and deleted_at > v_live
       and app_is_active_member(workspace_id)
       and (p_id is null or id = p_id);
    get diagnostics v_rows = row_count; v_total := v_total + v_rows;
  end if;

  if p_kind is null or p_kind = 'resource' then
    update resources set deleted_at = v_past - (now() - deleted_at) / 1000
     where owner_id = auth.uid() and deleted_at > v_live
       and app_is_active_member(workspace_id)
       and (p_id is null or id = p_id);
    get diagnostics v_rows = row_count; v_total := v_total + v_rows;
  end if;

  return v_total;
end;
$$;

-- ---------------------------------------------------------------- privileges

revoke execute on function app_shared_lesson(uuid)        from public, anon;
revoke execute on function app_shared_quiz(uuid)          from public, anon;
revoke execute on function app_restore_item(text, uuid)   from public, anon;
revoke execute on function app_empty_trash(text, uuid)    from public, anon;
revoke execute on function app_library_material_approved(uuid, uuid, uuid) from public, anon;
grant  execute on function app_shared_lesson(uuid)        to authenticated;
grant  execute on function app_shared_quiz(uuid)          to authenticated;
grant  execute on function app_restore_item(text, uuid)   to authenticated;
grant  execute on function app_empty_trash(text, uuid)    to authenticated;
grant  execute on function app_library_material_approved(uuid, uuid, uuid) to authenticated;
