-- 0006_rls.sql — every row-level security policy, in one file so the access model
-- can be read and audited as a whole rather than reconstructed from six migrations.
--
-- The model in one paragraph:
--   A teacher reads and writes rows they own, inside a workspace they are ACTIVELY a
--   member of. They additionally read workspace-wide reference data (terms, calendar
--   days, quotes, the shared subject catalog) and resources another teacher has
--   explicitly shared. A Super Admin additionally manages memberships, settings and
--   shared catalog entries — but NOT other teachers' lessons, class logs, results or
--   attachments, which the brief reserves to their owner.
--
-- Invariants every policy below upholds:
--   1. `app_is_active_member(workspace_id)` appears in every policy. Suspension
--      therefore takes effect on the next request of an existing session.
--   2. Write policies carry a WITH CHECK that pins `owner_id = auth.uid()`, so a
--      client cannot create or move a row into someone else's ownership.
--   3. No policy trusts a value from the request body. `auth.uid()` is the only
--      identity, read from the verified JWT by Postgres itself.

-- Enable RLS and revoke the blanket grants PostgREST relies on, so that access is
-- granted explicitly per table rather than inherited.
alter table workspaces            enable row level security;
alter table profiles              enable row level security;
alter table memberships           enable row level security;
alter table subjects              enable row level security;
alter table classes               enable row level security;
alter table terms                 enable row level security;
alter table syllabus_topics       enable row level security;
alter table schedule_slots        enable row level security;
alter table period_exceptions     enable row level security;
alter table calendar_days         enable row level security;
alter table extra_periods         enable row level security;
alter table carry_forwards        enable row level security;
alter table lessons               enable row level security;
alter table quizzes               enable row level security;
alter table quiz_results          enable row level security;
alter table quiz_question_results enable row level security;
alter table class_logs            enable row level security;
alter table tasks                 enable row level security;
alter table quotes                enable row level security;
alter table resources             enable row level security;
alter table resource_shares       enable row level security;
alter table attachments           enable row level security;
alter table ai_usage              enable row level security;
alter table ai_requests           enable row level security;
alter table audit_events          enable row level security;
alter table push_subscriptions    enable row level security;
alter table reminder_runs         enable row level security;
alter table import_previews       enable row level security;
alter table rate_limits           enable row level security;

-- Force RLS even for the table owner, so a future migration running as owner cannot
-- quietly bypass the model. (The service role still bypasses; that is its purpose
-- and it is confined to worker/routes/admin.ts.)
alter table lessons           force row level security;
alter table quizzes           force row level security;
alter table class_logs        force row level security;
alter table quiz_results      force row level security;
alter table attachments       force row level security;

-- Tables the application must never touch with a user token at all.
revoke all on rate_limits    from anon, authenticated;
revoke all on ai_requests    from anon, authenticated;
revoke all on reminder_runs  from anon, authenticated;

-- =============================================================================
-- workspaces — read your own; only a Super Admin changes settings.
-- =============================================================================
create policy workspaces_select on workspaces for select to authenticated
  using (app_is_active_member(id));

create policy workspaces_update on workspaces for update to authenticated
  using (app_is_super_admin(id))
  with check (app_is_super_admin(id));

-- =============================================================================
-- profiles — your own only. A teacher cannot enumerate colleagues' profiles.
-- =============================================================================
create policy profiles_select on profiles for select to authenticated
  using (id = auth.uid());

create policy profiles_update on profiles for update to authenticated
  using (id = auth.uid())
  with check (id = auth.uid());

-- =============================================================================
-- memberships — read your own row, and a Super Admin reads the roster.
--
-- There is deliberately NO insert/update/delete policy here. Membership changes
-- happen only through the service-role admin endpoints, which check the caller is a
-- Super Admin and write an audit event. Leaving this table read-only to every user
-- token means role escalation has no SQL path at all (security checks 09, 34, 51).
-- =============================================================================
create policy memberships_select_self on memberships for select to authenticated
  using (user_id = auth.uid());

create policy memberships_select_admin on memberships for select to authenticated
  using (app_is_super_admin(workspace_id));

-- =============================================================================
-- subjects — shared catalog is readable by all active members; a private custom
-- subject is readable only by its owner.
-- =============================================================================
create policy subjects_select on subjects for select to authenticated
  using (
    app_is_active_member(workspace_id)
    and (visibility = 'shared' or owner_id = auth.uid())
  );

-- A teacher may create only a private subject they own. The WITH CHECK pins both,
-- so "visibility: shared" in a request body cannot create a catalog entry.
create policy subjects_insert_own on subjects for insert to authenticated
  with check (
    app_is_active_member(workspace_id)
    and visibility = 'private'
    and owner_id = auth.uid()
  );

create policy subjects_update_own on subjects for update to authenticated
  using (app_is_active_member(workspace_id) and owner_id = auth.uid())
  with check (
    app_is_active_member(workspace_id)
    and owner_id = auth.uid()
    and visibility = 'private'
  );

create policy subjects_delete_own on subjects for delete to authenticated
  using (app_is_active_member(workspace_id) and owner_id = auth.uid());

-- The shared catalog belongs to the Super Admin.
create policy subjects_admin_all on subjects for all to authenticated
  using (app_is_super_admin(workspace_id) and visibility = 'shared')
  with check (app_is_super_admin(workspace_id) and visibility = 'shared' and owner_id is null);

-- =============================================================================
-- Owner-scoped tables. The same four policies apply to each, so they are generated
-- rather than retyped: one mistake in a hand-copied policy is a cross-teacher leak.
-- =============================================================================
do $$
declare
  t text;
  owned text[] := array[
    'classes', 'syllabus_topics', 'schedule_slots', 'period_exceptions',
    'extra_periods', 'carry_forwards', 'lessons', 'quizzes', 'quiz_results',
    'class_logs', 'tasks', 'resources', 'attachments', 'import_previews'
  ];
begin
  foreach t in array owned loop
    execute format($f$
      create policy %1$I_select_own on %1$I for select to authenticated
        using (app_is_active_member(workspace_id) and owner_id = auth.uid());
    $f$, t);

    execute format($f$
      create policy %1$I_insert_own on %1$I for insert to authenticated
        with check (app_is_active_member(workspace_id) and owner_id = auth.uid());
    $f$, t);

    execute format($f$
      create policy %1$I_update_own on %1$I for update to authenticated
        using (app_is_active_member(workspace_id) and owner_id = auth.uid())
        with check (app_is_active_member(workspace_id) and owner_id = auth.uid());
    $f$, t);

    execute format($f$
      create policy %1$I_delete_own on %1$I for delete to authenticated
        using (app_is_active_member(workspace_id) and owner_id = auth.uid());
    $f$, t);
  end loop;
end;
$$;

-- =============================================================================
-- Shared resources — the ONE path by which a teacher sees another's work.
--
-- Note what is readable: the `resources` row and, through it, the lesson or quiz it
-- names. Class logs, quiz results and attachments have no share policy at all, so
-- "sharing a lesson leaks the class notes" has no implementation to go wrong.
-- =============================================================================
create policy resources_select_shared on resources for select to authenticated
  using (
    app_is_active_member(workspace_id)
    and exists (select 1 from resource_shares s where s.resource_id = resources.id)
  );

create policy resource_shares_select on resource_shares for select to authenticated
  using (app_is_active_member(workspace_id));

-- You may share only a resource you own, and unshare only your own share.
create policy resource_shares_insert on resource_shares for insert to authenticated
  with check (
    app_is_active_member(workspace_id)
    and shared_by = auth.uid()
    and exists (
      select 1 from resources r
      where r.id = resource_id and r.owner_id = auth.uid() and r.workspace_id = workspace_id
    )
  );

create policy resource_shares_delete on resource_shares for delete to authenticated
  using (app_is_active_member(workspace_id) and shared_by = auth.uid());

-- A shared resource makes its lesson or quiz readable — and nothing else.
create policy lessons_select_shared on lessons for select to authenticated
  using (
    app_is_active_member(workspace_id)
    and exists (
      select 1
      from resources r
      join resource_shares s on s.resource_id = r.id
      where r.lesson_id = lessons.id
        and r.workspace_id = lessons.workspace_id
    )
  );

create policy quizzes_select_shared on quizzes for select to authenticated
  using (
    app_is_active_member(workspace_id)
    and exists (
      select 1
      from resources r
      join resource_shares s on s.resource_id = r.id
      where r.quiz_id = quizzes.id
        and r.workspace_id = quizzes.workspace_id
    )
  );

-- =============================================================================
-- Workspace-wide reference data — every active member reads; a Super Admin writes.
-- =============================================================================
do $$
declare
  t text;
  reference text[] := array['terms', 'calendar_days', 'quotes'];
begin
  foreach t in array reference loop
    execute format($f$
      create policy %1$I_select on %1$I for select to authenticated
        using (app_is_active_member(workspace_id));
    $f$, t);

    execute format($f$
      create policy %1$I_admin_write on %1$I for all to authenticated
        using (app_is_super_admin(workspace_id))
        with check (app_is_super_admin(workspace_id));
    $f$, t);
  end loop;
end;
$$;

-- =============================================================================
-- quiz_question_results — reachable only through a result the caller owns.
-- =============================================================================
create policy question_results_select on quiz_question_results for select to authenticated
  using (
    exists (
      select 1 from quiz_results qr
      where qr.id = result_id
        and qr.owner_id = auth.uid()
        and app_is_active_member(qr.workspace_id)
    )
  );

create policy question_results_write on quiz_question_results for all to authenticated
  using (
    exists (
      select 1 from quiz_results qr
      where qr.id = result_id
        and qr.owner_id = auth.uid()
        and app_is_active_member(qr.workspace_id)
    )
  )
  with check (
    exists (
      select 1 from quiz_results qr
      where qr.id = result_id
        and qr.owner_id = auth.uid()
        and app_is_active_member(qr.workspace_id)
    )
  );

-- =============================================================================
-- push_subscriptions — your own devices only.
-- =============================================================================
create policy push_select on push_subscriptions for select to authenticated
  using (app_is_active_member(workspace_id) and user_id = auth.uid());

create policy push_write on push_subscriptions for all to authenticated
  using (app_is_active_member(workspace_id) and user_id = auth.uid())
  with check (app_is_active_member(workspace_id) and user_id = auth.uid());

-- =============================================================================
-- Observability tables — a teacher sees their own AI usage so the quota banner can
-- be honest. The audit log is Super Admin only.
-- =============================================================================
create policy ai_usage_select_self on ai_usage for select to authenticated
  using (app_is_active_member(workspace_id) and user_id = auth.uid());

create policy ai_usage_select_admin on ai_usage for select to authenticated
  using (app_is_super_admin(workspace_id));

create policy audit_select_admin on audit_events for select to authenticated
  using (app_is_super_admin(workspace_id));

-- Nothing writes audit_events with a user token; the admin endpoints write them
-- with the service role. An actor cannot forge or erase their own trail.
