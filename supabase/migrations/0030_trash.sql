-- 0030_trash.sql — a 30-day trash for a teacher's own work.
--
-- THE PROBLEM. Every delete in LessonWell was permanent. `DELETE
-- /api/lessons/:id` removed the row, cascaded to its attachments and deleted
-- the files from storage; there was no undo anywhere, and the only recovery
-- was `scripts/restore.mjs`, which clears every table and reloads a backup --
-- rolling the whole school back to recover one lesson. That is a tool for a
-- catastrophe, not for a teacher who tapped the wrong row between periods. So
-- the commonest accident in the product had the least proportionate remedy.
--
-- WHAT THIS DOES. Four tables gain `deleted_at`. Deleting sets it; the row
-- stays, invisible, for 30 days; then the scheduled sweep removes it for good.
-- A teacher may restore it or empty it early.
--
-- WHERE "INVISIBLE" IS ENFORCED, AND WHY HERE. In the SELECT policies, not in
-- the route handlers. This codebase already has a reversible-removal feature
-- enforced in routes -- `archived` on classes and subjects -- and it has failed
-- twice: `worker/routes/curriculum.ts` records that an archived class "could
-- never appear in any list, so nothing could ever bring it back", and three
-- screens had to start re-requesting archived rows because a missing class name
-- "reads as data loss". There are three hand-written copies of that filter.
--
-- A trash has around THIRTY readers across the Worker, plus two SQL functions.
-- Remembering is not a strategy. With the predicate in the policy, a trashed
-- row is invisible to every query that exists today and every query written
-- next year, which is CLAUDE.md rule 1 and ADR-002 applied rather than quoted.
--
-- WHAT A POLICY CANNOT REACH, and is therefore handled explicitly below or in
-- the Worker:
--
--   * `app_shared_lesson` / `app_shared_quiz` are `security definer` and read
--     PAST row-level security by design -- that is their purpose, and the
--     integration tests prove it. Both are replaced here.
--   * `viewAsClient` uses the SERVICE ROLE, which bypasses RLS entirely. Those
--     two reads are filtered by hand in `worker/routes/admin.ts`; nothing in
--     the database can do it for them.
--
-- WHAT IS NOT IN SCOPE. `classes` and `subjects` already archive reversibly;
-- giving them a second recovery system would be two mechanisms for one idea.
-- `class_logs` has no delete endpoint at all. Tasks, timetable slots and
-- holidays are seconds to recreate, and a trash full of them is a trash nobody
-- reads.

-- --------------------------------------------------------------- the column

alter table lessons         add column deleted_at timestamptz;
alter table quizzes         add column deleted_at timestamptz;
alter table syllabus_topics add column deleted_at timestamptz;
alter table resources       add column deleted_at timestamptz;

comment on column lessons.deleted_at is
  'When the teacher moved this to the trash. Null means live. Purged 30 days later by app_purge_trash.';

/*
 * Partial indexes on the trashed rows only.
 *
 * Every ordinary query now carries `deleted_at is null`, and the trash screen
 * wants the opposite. Both are a small fraction of the table, so a partial
 * index on the rare side keeps the sweep and the trash list cheap without
 * adding width to the common path.
 */
create index lessons_trashed_idx         on lessons (owner_id, deleted_at)         where deleted_at is not null;
create index quizzes_trashed_idx         on quizzes (owner_id, deleted_at)         where deleted_at is not null;
create index syllabus_topics_trashed_idx on syllabus_topics (owner_id, deleted_at) where deleted_at is not null;
create index resources_trashed_idx       on resources (owner_id, deleted_at)       where deleted_at is not null;

-- ------------------------------------------------- the unique indexes, fixed
--
-- THIS IS THE PART THAT WOULD HAVE OBSTRUCTED ORDINARY WORK.
--
-- `lessons_period_unique` is `(workspace_id, owner_id, period_key) where
-- period_key is not null`. A trashed lesson keeps its period_key, so it keeps
-- the slot: a teacher deletes Monday's lesson, writes a replacement for the
-- same period, and PostgREST returns 23505 -> 409, which `worker/supabase.ts`
-- maps to `already_exists` and the client renders as "That already exists." --
-- about a lesson they can no longer see anywhere.
--
-- `syllabus_topics_identity_idx` has no predicate at all and fails twice over:
-- the same 409 on a single add, and worse on re-import, because the syllabus
-- importer builds its duplicate set from a plain read. A trashed topic is in
-- that set, so re-importing to recover it reports the row as already present
-- and SILENTLY SKIPS it.
--
-- Both are recreated with the predicate. Note 0021's header argues at length
-- that its index is the backstop against duplicate imports: the backstop is
-- kept exactly as it was for live rows, and only stops applying to rows the
-- teacher has thrown away.

drop index if exists lessons_period_unique;
create unique index lessons_period_unique
  on lessons (workspace_id, owner_id, period_key)
  where period_key is not null and deleted_at is null;

drop index if exists syllabus_topics_identity_idx;
create unique index syllabus_topics_identity_idx
  on syllabus_topics (
    workspace_id,
    owner_id,
    subject_id,
    coalesce(class_id, '00000000-0000-0000-0000-000000000000'::uuid),
    lower(trim(unit)),
    lower(trim(title))
  )
  where deleted_at is null;

-- ------------------------------------------------------------- the policies
--
-- SELECT gains the predicate, so a trashed row is invisible.
--
-- UPDATE gains it in USING, so a row nobody can see cannot be quietly edited
-- through a direct PostgREST call -- and 0009's header is explicit that the
-- browser holding the anon key makes that a real surface rather than a
-- theoretical one.
--
-- NEITHER TRASHING NOR RESTORING CAN BE AN ORDINARY UPDATE, and the reason is
-- a PostgreSQL behaviour that is easy to design straight past: when a table has
-- a SELECT policy, an UPDATE requires the NEW row to satisfy it as well. So the
-- instant a teacher sets `deleted_at` on her own lesson, the resulting row
-- fails her own SELECT policy and Postgres refuses the statement with
--
--     new row violates row-level security policy for table "lessons"
--
-- The first draft of this migration had trashing as a plain UPDATE from the
-- route and restoring as a function. The integration tests refused to trash
-- anything, which is how this was found; `set title = ...` succeeded on the
-- same row in the same breath, which is what made it legible. Both directions
-- now go through `security definer` functions -- which is the better shape
-- anyway: trash and restore are each one audited path rather than any client
-- that can write a column.
--
-- Every policy keeps its `app_is_active_member(workspace_id)` clause
-- (CLAUDE.md rule 1). DELETE policies are deliberately untouched: the purge
-- runs as the service role, and a teacher emptying their trash goes through
-- `app_empty_trash`.

/*
 * `resources` is handled separately AFTER this loop, not in it.
 *
 * Migration 0009 replaced `resources_update_own` with a specialised version
 * whose WITH CHECK verifies that the lesson, quiz or attachment a resource
 * points at belongs to the caller -- the fix for a teacher repointing their own
 * library entry at a colleague's lesson. Recreating it from the generic
 * template here silently threw those checks away, and two integration tests
 * caught it immediately. They are reproduced in full below, with only the
 * `deleted_at` test added.
 */
do $$
declare
  t text;
  trashable text[] := array['lessons', 'quizzes', 'syllabus_topics'];
begin
  foreach t in array trashable loop
    execute format($f$ drop policy %1$I_select_own on %1$I; $f$, t);
    execute format($f$
      create policy %1$I_select_own on %1$I for select to authenticated
        using (
          app_is_active_member(workspace_id)
          and owner_id = auth.uid()
          and deleted_at is null
        );
    $f$, t);

    execute format($f$ drop policy %1$I_update_own on %1$I; $f$, t);
    execute format($f$
      create policy %1$I_update_own on %1$I for update to authenticated
        using (
          app_is_active_member(workspace_id)
          and owner_id = auth.uid()
          and deleted_at is null
        )
        with check (app_is_active_member(workspace_id) and owner_id = auth.uid());
    $f$, t);
  end loop;
end;
$$;

/*
 * `resources`: the SELECT policy from the generic template, and the UPDATE
 * policy from 0009 with its ownership checks kept intact.
 */
drop policy resources_select_own on resources;
create policy resources_select_own on resources for select to authenticated
  using (
    app_is_active_member(workspace_id)
    and owner_id = auth.uid()
    and deleted_at is null
  );

drop policy resources_update_own on resources;
create policy resources_update_own on resources for update to authenticated
  using (
    app_is_active_member(workspace_id)
    and owner_id = auth.uid()
    and deleted_at is null
  )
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

/*
 * The Super Admin's widened read (0028) narrows the same way.
 *
 * The owner may read a teacher's work; they may not read what a teacher threw
 * away. A trash is a private workspace, and the line 0028 drew was about
 * running the school, not about looking through the bin.
 */
drop policy lessons_select_super_admin on lessons;
create policy lessons_select_super_admin on lessons for select to authenticated
  using (app_is_super_admin(workspace_id) and deleted_at is null);

drop policy syllabus_topics_select_super_admin on syllabus_topics;
create policy syllabus_topics_select_super_admin on syllabus_topics for select to authenticated
  using (app_is_super_admin(workspace_id) and deleted_at is null);

/*
 * The shared-library read.
 *
 * Today a hard delete cascades `resources` -> `resource_shares` and revokes a
 * colleague's access. A soft delete fires NEITHER cascade, so without this a
 * trashed library entry would stay in the school library.
 */
drop policy resources_select_shared on resources;
create policy resources_select_shared on resources for select to authenticated
  using (
    app_is_active_member(workspace_id)
    and deleted_at is null
    and exists (select 1 from resource_shares s where s.resource_id = resources.id)
  );

-- ------------------------------------- the two functions that bypass the RLS
--
-- `app_shared_lesson` and `app_shared_quiz` are `security definer`: they read
-- past row-level security on purpose, so a colleague can open a lesson shared
-- with them. That means the policy changes above do NOT cover them, and
-- without this a trashed lesson would still be readable -- and projectable --
-- by every active member of the workspace, through
-- `GET /api/lessons/:id/presentation`. That is CLAUDE.md rule 3: the boundary
-- that decides what reaches a projector in front of a class.
--
-- Both the content row AND the joined resource must be live. A trashed library
-- entry must stop making its lesson visible even when the lesson itself is
-- fine, because un-sharing is exactly what trashing the entry means.
--
-- Bodies are otherwise unchanged from 0009; only the two `deleted_at` tests
-- are added.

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
    and q.deleted_at is null
    and r.deleted_at is null
  limit 1;
$$;

/*
 * How long a teacher has to change their mind. One number, everywhere.
 *
 * Defined HERE, before its first caller, and not beside the purge where it
 * reads more naturally: `app_trash_list` is `language sql`, so Postgres parses
 * and resolves its body at CREATE time. A function defined later in the same
 * file does not exist yet, and the migration fails with "function
 * app_trash_retention_days() does not exist".
 */
create or replace function app_trash_retention_days()
returns integer
language sql
immutable
as $$ select 30 $$;

-- --------------------------------------------------------- reading the trash
--
-- The policies now hide trashed rows from their own owner, so the trash screen
-- needs a path that sees them. `security definer` is the established way to
-- "see more than the policy allows" in this codebase -- `app_shared_lesson`
-- above is the precedent -- and the rule those follow is re-asserted here: the
-- membership check that RLS would have done is done INSIDE the body, because
-- RLS is no longer doing it.
--
-- Owner-only, with no parameter for whose trash to read. There is deliberately
-- no `?scope=` and no administrator path: a trash is the most private thing in
-- the product, and the Super Admin's widened read was narrowed above for the
-- same reason.

create or replace function app_trash_list()
returns table (
  kind       text,
  id         uuid,
  title      text,
  deleted_at timestamptz
)
language sql
stable
security definer
set search_path = public, pg_catalog
as $$
  select 'lesson'::text, l.id, l.title, l.deleted_at
    from lessons l
   where l.owner_id = auth.uid()
     and l.deleted_at is not null
     and l.deleted_at > now() - make_interval(days => app_trash_retention_days())
     and app_is_active_member(l.workspace_id)
  union all
  select 'quiz'::text, q.id, q.title, q.deleted_at
    from quizzes q
   where q.owner_id = auth.uid()
     and q.deleted_at is not null
     and q.deleted_at > now() - make_interval(days => app_trash_retention_days())
     and app_is_active_member(q.workspace_id)
  union all
  select 'topic'::text, t.id, t.title, t.deleted_at
    from syllabus_topics t
   where t.owner_id = auth.uid()
     and t.deleted_at is not null
     and t.deleted_at > now() - make_interval(days => app_trash_retention_days())
     and app_is_active_member(t.workspace_id)
  union all
  select 'resource'::text, r.id, r.title, r.deleted_at
    from resources r
   where r.owner_id = auth.uid()
     and r.deleted_at is not null
     and r.deleted_at > now() - make_interval(days => app_trash_retention_days())
     and app_is_active_member(r.workspace_id)
  order by 4 desc
  limit 200;
$$;

/*
 * Trash.
 *
 * A function for the reason given above: an ordinary UPDATE cannot set
 * `deleted_at`, because the new row would fail the SELECT policy that the same
 * column controls.
 *
 * `p_kind` is matched against a fixed list and never interpolated. This is a
 * definer function, so a table name taken from a caller would be the whole
 * database.
 *
 * Idempotent: trashing something already in the trash returns false and changes
 * nothing, so a double tap or a replayed offline request is a no-op rather than
 * a second, later expiry date.
 */
create or replace function app_trash_item(p_kind text, p_id uuid)
returns boolean
language plpgsql
volatile
security definer
set search_path = public, pg_catalog
as $$
declare
  /*
   * `v_rows` is captured IMMEDIATELY after each primary update and never
   * re-read, because the library-entry cascade below runs its own update and
   * would otherwise overwrite the count -- which it did: every lesson trash
   * returned false while having worked perfectly.
   */
  v_rows integer := 0;
begin
  if p_kind = 'lesson' then
    update lessons set deleted_at = now()
     where id = p_id and owner_id = auth.uid() and deleted_at is null
       and app_is_active_member(workspace_id);

    get diagnostics v_rows = row_count;
    /*
     * The library entry goes with it, and comes back with it.
     *
     * A hard delete used to cascade `resources` -> `resource_shares` and
     * revoke a colleague's access. A soft delete fires neither, so without
     * this the entry stayed LISTED -- in the owner's library and in every
     * colleague's -- while opening it returned 404, and the delete dialog's
     * promise that "its entry in the school library goes with it, so a
     * colleague it was shared with loses it too" was simply false. Found by
     * an adversarial review.
     *
     * This is the ONLY soft delete that cascades, and it is not a general
     * rule: a lesson's class log stays, because the log records a class that
     * really happened. The library entry is different -- it exists only to
     * point at the lesson, so it cannot outlive it.
     */
    if v_rows = 1 then
      update resources set deleted_at = now()
       where lesson_id = p_id and owner_id = auth.uid() and deleted_at is null;
    end if;
  elsif p_kind = 'quiz' then
    /*
     * THE RESULTS GUARD LIVES HERE, not only in the route.
     *
     * `worker/routes/quizzes.ts` refuses to trash a quiz that has recorded
     * class results, and an earlier version of this file cited that route as
     * the reason the cascade below is safe. That was wrong, and an adversarial
     * review caught it: this function is granted to `authenticated`, the
     * browser holds the anon key and the teacher's JWT, and
     * `POST /rest/v1/rpc/app_trash_item` reaches it with no route in the way.
     * `worker/routes/admin.ts` already states the rule this broke -- "a route
     * check alone is optional: the browser holds the public anon key and can
     * PATCH PostgREST directly".
     *
     * What it would have cost: `quiz_results.quiz_id` is ON DELETE CASCADE, so
     * thirty days later a timer would destroy the school's record of a sitting
     * that really happened. The route refusal stays, because it produces a
     * sentence a teacher can act on; this is the one that makes it true.
     */
    if exists (select 1 from quiz_results r where r.quiz_id = p_id) then
      return false;
    end if;

    update quizzes set deleted_at = now()
     where id = p_id and owner_id = auth.uid() and deleted_at is null
       and app_is_active_member(workspace_id);

    get diagnostics v_rows = row_count;
    -- Its library entry too; see the note on the lesson branch.
    if v_rows = 1 then
      update resources set deleted_at = now()
       where quiz_id = p_id and owner_id = auth.uid() and deleted_at is null;
    end if;
  elsif p_kind = 'topic' then
    update syllabus_topics set deleted_at = now()
     where id = p_id and owner_id = auth.uid() and deleted_at is null
       and app_is_active_member(workspace_id);
    get diagnostics v_rows = row_count;
  elsif p_kind = 'resource' then
    update resources set deleted_at = now()
     where id = p_id and owner_id = auth.uid() and deleted_at is null
       and app_is_active_member(workspace_id);
    get diagnostics v_rows = row_count;
  else
    raise exception 'unknown kind %', p_kind;
  end if;

  return v_rows = 1;
end;
$$;

/*
 * Restore.
 *
 * A function rather than an UPDATE because the update policy's USING clause
 * now refuses a trashed row -- deliberately, so that restore is one audited
 * path instead of any client able to write a column.
 *
 * `p_kind` is matched against a fixed list and never interpolated: this is a
 * definer function, so a table name taken from a caller would be the whole
 * database.
 *
 * It does NOT touch `status`. A lesson that was archived when it was trashed
 * comes back archived, not as a draft -- archive and trash are different
 * states and must compose rather than collapse.
 *
 * RETURNS A WORD, not a boolean, because there are three outcomes and the
 * teacher needs to be told which. The third was found by an adversarial
 * review and is the commonest recovery the design itself describes:
 *
 *   restored    it is back.
 *   not_found   not yours, already restored, or already purged. One answer for
 *               all three, so a caller cannot probe for somebody else's ids.
 *   slot_taken  the period, or the topic's identity, has been reused while
 *               this sat in the trash. The predicated unique indexes free the
 *               slot when a row is trashed -- deliberately, so a replacement
 *               can be written -- which means restoring collides with that
 *               replacement. Postgres raises 23505, PostgREST turns it into a
 *               409, and the client used to render "That already exists."
 *               about a lesson the teacher could not see, with no way forward.
 */
create or replace function app_restore_item(p_kind text, p_id uuid)
returns text
language plpgsql
volatile
security definer
set search_path = public, pg_catalog
as $$
declare
  v_rows integer := 0;
begin
  begin
    if p_kind = 'lesson' then
      update lessons set deleted_at = null
       where id = p_id and owner_id = auth.uid() and deleted_at is not null
         and app_is_active_member(workspace_id);
      get diagnostics v_rows = row_count;
      -- The library entry came with it; it goes back with it. Otherwise
      -- trashing and restoring would quietly un-share a lesson for good.
      if v_rows = 1 then
        update resources set deleted_at = null
         where lesson_id = p_id and owner_id = auth.uid() and deleted_at is not null;
      end if;
      -- v_rows must keep describing the LESSON, not the cascade.
      v_rows := case when v_rows = 1 then 1 else 0 end;
    elsif p_kind = 'quiz' then
      update quizzes set deleted_at = null
       where id = p_id and owner_id = auth.uid() and deleted_at is not null
         and app_is_active_member(workspace_id);
      get diagnostics v_rows = row_count;
      if v_rows = 1 then
        update resources set deleted_at = null
         where quiz_id = p_id and owner_id = auth.uid() and deleted_at is not null;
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

-- ------------------------------------------------------------- the purge
--
-- Two functions, not one, because Postgres cannot make the HTTP call that
-- deletes a file from Supabase Storage -- there is no pg_net in this project.
-- So the Worker asks what is due, deletes the objects, and only then tells the
-- database to remove the rows.
--
-- THE ORDER IS NOT A DETAIL. Rows first would lose the storage paths and
-- recreate the orphaned-file bug `worker/routes/lessons.ts` was written to fix:
-- unlistable, unreferenced objects on a 1 GB bucket that only grows. Objects
-- first means a failure leaves the row in the trash -- and the purge is then
-- SELF-HEALING, because "deleted more than 30 days ago" is still true on the
-- next tick. No claim table, no retry queue, no bookkeeping.


/*
 * What is due, with the storage paths the Worker must delete first.
 *
 * `p_limit` bounds the tick: the Workers free plan allows 50 subrequests per
 * request and the sweep already spends some on reminders. `order by` makes the
 * batch deterministic, so a row that cannot make progress cannot silently
 * reoccupy the head of every tick while others wait behind it.
 *
 * `force` is the escape hatch for a row that can NEVER be confirmed.
 * Supabase's bulk delete names back the objects it removed, and an object that
 * is already absent is not named -- so an attachment row whose upload never
 * finished (the row is written before the bytes are sent, and a weak phone
 * connection makes that routine) would keep its lesson in the purge queue for
 * ever. Seven days past the window, the files are either gone or unreachable,
 * and keeping the row for ever is the worse of the two failures. The Worker
 * logs when it uses this.
 */
create or replace function app_trash_due(p_limit integer default 50)
returns table (
  kind          text,
  id            uuid,
  workspace_id  uuid,
  storage_paths text[],
  force         boolean
)
language sql
stable
security definer
set search_path = public, pg_catalog
as $$
  select
    'lesson'::text,
    l.id,
    l.workspace_id,
    coalesce(
      (select array_agg(a.storage_path) from attachments a where a.lesson_id = l.id),
      '{}'::text[]
    ),
    l.deleted_at < now() - make_interval(days => app_trash_retention_days() + 7)
  from lessons l
  where l.deleted_at < now() - make_interval(days => app_trash_retention_days())
  union all
  select 'quiz'::text, q.id, q.workspace_id, '{}'::text[], false
    from quizzes q
   where q.deleted_at < now() - make_interval(days => app_trash_retention_days())
  union all
  select 'topic'::text, t.id, t.workspace_id, '{}'::text[], false
    from syllabus_topics t
   where t.deleted_at < now() - make_interval(days => app_trash_retention_days())
  union all
  select 'resource'::text, r.id, r.workspace_id, '{}'::text[], false
    from resources r
   where r.deleted_at < now() - make_interval(days => app_trash_retention_days())
  order by 1, 2
  limit p_limit;
$$;

/*
 * Remove for good. Called only after the objects are gone.
 *
 * Re-checks `deleted_at is not null` rather than trusting the caller's id
 * list: this is a hard delete behind a definer function, and the id arrives
 * over the wire. A live row must not be destroyable by passing its id here.
 *
 * The cascades are the point of no return, and they are deliberate:
 * `quiz_results` cascades from a quiz, `carry_forwards` from a topic,
 * `resource_shares` and the library entry from a resource -- and a lesson or
 * quiz purge takes its library entry with it, which is the one cascade a
 * teacher never explicitly asked for.
 *
 * A quiz holding results cannot reach here, and the guard that makes that true
 * is in `app_trash_item` rather than in a route -- see the long note there.
 * This function re-checks it anyway: it is the last gate before a hard delete
 * of a sitting the school recorded, and a belt-and-braces `exists` costs one
 * index lookup against losing marks to a timer.
 */
create or replace function app_purge_trash(p_kind text, p_ids uuid[])
returns integer
language plpgsql
volatile
security definer
set search_path = public, pg_catalog
as $$
declare
  v_rows integer := 0;
begin
  if p_kind = 'lesson' then
    delete from lessons where id = any(p_ids) and deleted_at is not null;
  elsif p_kind = 'quiz' then
    delete from quizzes q
     where q.id = any(p_ids)
       and q.deleted_at is not null
       -- Never destroy a sitting the school recorded. See the header.
       and not exists (select 1 from quiz_results r where r.quiz_id = q.id);
  elsif p_kind = 'topic' then
    delete from syllabus_topics where id = any(p_ids) and deleted_at is not null;
  elsif p_kind = 'resource' then
    delete from resources where id = any(p_ids) and deleted_at is not null;
  else
    raise exception 'unknown kind %', p_kind;
  end if;

  get diagnostics v_rows = row_count;
  return v_rows;
end;
$$;

/*
 * Emptying early, which a teacher may do for one item or for everything.
 *
 * Marks the chosen rows as due by back-dating `deleted_at` past the retention
 * window, rather than deleting them here. The ordinary purge then collects
 * them on the next tick -- including their storage objects, which this
 * function cannot delete. One code path owns destruction, so "empty now" can
 * never become the route that leaks files into the bucket.
 *
 * It returns how many rows it marked so the screen can say something true.
 */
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
  v_past  timestamptz := now() - make_interval(days => app_trash_retention_days() + 1);
begin
  if p_kind is null or p_kind = 'lesson' then
    update lessons set deleted_at = v_past
     where owner_id = auth.uid() and deleted_at is not null
       and app_is_active_member(workspace_id)
       and (p_id is null or id = p_id);
    get diagnostics v_rows = row_count; v_total := v_total + v_rows;
  end if;

  if p_kind is null or p_kind = 'quiz' then
    update quizzes set deleted_at = v_past
     where owner_id = auth.uid() and deleted_at is not null
       and app_is_active_member(workspace_id)
       and (p_id is null or id = p_id);
    get diagnostics v_rows = row_count; v_total := v_total + v_rows;
  end if;

  if p_kind is null or p_kind = 'topic' then
    update syllabus_topics set deleted_at = v_past
     where owner_id = auth.uid() and deleted_at is not null
       and app_is_active_member(workspace_id)
       and (p_id is null or id = p_id);
    get diagnostics v_rows = row_count; v_total := v_total + v_rows;
  end if;

  if p_kind is null or p_kind = 'resource' then
    update resources set deleted_at = v_past
     where owner_id = auth.uid() and deleted_at is not null
       and app_is_active_member(workspace_id)
       and (p_id is null or id = p_id);
    get diagnostics v_rows = row_count; v_total := v_total + v_rows;
  end if;

  return v_total;
end;
$$;

-- --------------------------------------------------------------- privileges
--
-- The same posture 0009 and 0005 use: revoked from everyone, then granted to
-- exactly the role that needs it. A teacher may read and manage their own
-- trash; only the service role may ask what is due or destroy anything.

revoke execute on function app_trash_item(text, uuid)           from public, anon;
revoke execute on function app_trash_list()                     from public, anon;
revoke execute on function app_restore_item(text, uuid)         from public, anon;
revoke execute on function app_empty_trash(text, uuid)          from public, anon;
revoke execute on function app_trash_due(integer)               from public, anon, authenticated;
revoke execute on function app_purge_trash(text, uuid[])        from public, anon, authenticated;

grant execute on function app_trash_item(text, uuid)   to authenticated;
grant execute on function app_trash_list()             to authenticated;
grant execute on function app_restore_item(text, uuid) to authenticated;
grant execute on function app_empty_trash(text, uuid)  to authenticated;
grant execute on function app_trash_due(integer)        to service_role;
grant execute on function app_purge_trash(text, uuid[]) to service_role;

comment on function app_trash_due(integer) is
  'Rows past the retention window, with the storage paths the Worker must delete BEFORE calling app_purge_trash. Service role only.';
comment on function app_empty_trash(text, uuid) is
  'Back-dates the caller own trashed rows so the ordinary purge collects them, including their files. Does not delete: one code path owns destruction.';
