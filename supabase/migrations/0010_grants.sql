-- 0010_grants.sql — the table privileges the PostgREST roles need.
--
-- WHY THIS EXISTS
--
-- Row-level security decides WHICH ROWS a role may see. It does not grant the
-- right to run the statement in the first place — that is an ordinary SQL
-- privilege, and the two are independent.
--
-- Supabase's default privileges for a table created by the `postgres` role give
-- `anon`, `authenticated` and `service_role` only `REFERENCES`, `TRIGGER` and
-- `TRUNCATE`. They do NOT include `SELECT`, `INSERT`, `UPDATE` or `DELETE`. So
-- after migrations 0001-0009 every policy was correct and every query still
-- failed with "permission denied for table …", for the Super Admin as much as
-- for anybody else. The application could not read a single row.
--
-- This was not caught earlier because the test harness simulated the grants it
-- assumed PostgREST would have. It now loads this migration instead, so the
-- tests run under the privileges production actually has. See tests/support/db.ts.
--
-- Granting explicitly here is also better than relying on a platform default:
-- the privilege model is visible in the repository, reviewable in a diff, and
-- identical wherever the migrations are applied.
--
-- THE SHAPE
--
--   authenticated  full CRUD on the tables a teacher works with; RLS then
--                  narrows every statement to their own rows.
--   authenticated  SELECT only on the two observability tables, so "no user
--                  token can write the audit log" is enforced by privilege as
--                  well as by the absence of a policy.
--   authenticated  nothing at all on the three internal tables.
--   anon           nothing. An unauthenticated visitor reads no application
--                  data; the only public endpoints are /api/health and
--                  /api/config, which touch no table.
--   service_role   everything, for the admin and scheduled paths.

-- ----------------------------------------------------------------- schema use
grant usage on schema public to anon, authenticated, service_role;

-- --------------------------------------------------- full CRUD, narrowed by RLS
do $$
declare
  t text;
  crud text[] := array[
    'workspaces', 'profiles', 'memberships',
    'subjects', 'classes', 'terms', 'syllabus_topics',
    'schedule_slots', 'period_exceptions', 'calendar_days', 'extra_periods',
    'carry_forwards',
    'lessons', 'quizzes', 'quiz_results', 'quiz_question_results',
    'class_logs', 'tasks', 'quotes',
    'resources', 'resource_shares', 'attachments',
    'push_subscriptions', 'import_previews'
  ];
begin
  foreach t in array crud loop
    execute format('grant select, insert, update, delete on public.%I to authenticated', t);
  end loop;
end;
$$;

-- --------------------------------------------- read-only for a signed-in user
--
-- A teacher sees their own AI usage so the quota banner can be honest, and a
-- Super Admin sees the audit log. Neither may write: `audit_events` has no
-- insert policy, and removing the privilege as well means an attempt fails at
-- the privilege check rather than relying on the absence of a policy.
grant select on public.ai_usage     to authenticated;
grant select on public.audit_events to authenticated;

-- ------------------------------------------------------ never a user token
--
-- Repeated from 0006 so that this file is the complete statement of the
-- privilege model, and so re-running it cannot silently widen anything.
revoke all on public.rate_limits   from anon, authenticated;
revoke all on public.ai_requests   from anon, authenticated;
revoke all on public.reminder_runs from anon, authenticated;

-- ------------------------------------------------------------- anon gets none
do $$
declare t record;
begin
  for t in select tablename from pg_tables where schemaname = 'public' loop
    execute format('revoke all on public.%I from anon', t.tablename);
  end loop;
end;
$$;

-- ---------------------------------------------------------------- service role
do $$
declare t record;
begin
  for t in select tablename from pg_tables where schemaname = 'public' loop
    execute format('grant all on public.%I to service_role', t.tablename);
  end loop;
end;
$$;

grant usage, select on all sequences in schema public to authenticated, service_role;

-- --------------------------------------------------------- future migrations
--
-- So that a table added later does not silently arrive without privileges and
-- reproduce exactly the failure this migration fixes. A new table still needs
-- its own RLS policy; these defaults only grant the statement, never the rows.
alter default privileges in schema public
  grant select, insert, update, delete on tables to authenticated;
alter default privileges in schema public
  grant all on tables to service_role;
alter default privileges in schema public
  grant usage, select on sequences to authenticated, service_role;
