-- 0029_teacher_ai_keys.sql — a teacher's OWN provider key, sealed.
--
-- WHY THE TABLE EXISTS. Groq meters per ORGANISATION, so the school's second
-- key buys resilience and not one extra request (see the comment on
-- `GROQ_API_KEY_FALLBACK` in worker/env.ts). The only way the school gets more
-- AI capacity for nothing is a teacher bringing a key cut from their own Groq
-- account. One row here means that teacher's requests stop drawing on the
-- school's daily allowance, and the maths teacher drafting a quiz for every
-- class is no longer rationed by what the PE teacher might need.
--
-- WHAT IS STORED, AND WHAT IS NOT. Not the key. `worker/crypto.ts` seals the
-- plaintext with AES-GCM under the Worker secret `AI_KEY_SECRET` and only the
-- ciphertext, the per-encryption IV and the last four characters reach
-- Postgres. A leaked database -- or a leaked backup, which is the likelier one
-- -- therefore yields nothing usable, because the secret that opens it lives
-- only in the Worker. That is CLAUDE.md rule 5 applied to a credential the
-- teacher owns rather than one the school does.
--
-- Encryption is in the Worker and NOT in Postgres on purpose. `pgcrypto` would
-- have put the plaintext in a SQL statement, which means it passes through
-- PostgREST, through the query path and into any statement log along the way --
-- and the test harness runs these migrations against PGlite, which has no
-- pgcrypto to call.
--
-- ------------------------------------------------------- OWNER-ONLY, AND WHY
--
-- 0028 deliberately widened lessons, quiz_results, class_logs and
-- syllabus_topics so the school owner can read a teacher's WORK. This table is
-- not one of them and must never become one. The next person to read these two
-- migrations together will notice the inconsistency, so it is written down
-- here: a teacher's Groq key is not their work, it is their CREDENTIAL, cut
-- from an account that belongs to them personally and usable outside this
-- product entirely. 0028's argument -- that a head needs to know whether the
-- syllabus was covered -- has no analogue here; there is nothing a Super Admin
-- or an administrator could legitimately learn from another person's API key.
--
-- So: no `app_is_super_admin` policy, no `app_is_admin` policy, no read for
-- anybody but `owner_id = auth.uid()`. If a future migration adds one, it is a
-- mistake, not an extension.
--
-- PORTABILITY. Nothing exotic, because the test suite applies these migrations
-- to PGlite and has been taken down twice that way: `btree_gist` in a draft
-- 0025 and `auth.mfa_factors` in a draft 0027. This file uses only plain
-- columns, checks, a primary key and the `app_*` helpers that 0001 defines.

create table teacher_ai_keys (
  -- The pair is the primary key: one key per member, so a second paste
  -- REPLACES the first instead of leaving two rows and a question about which
  -- one the AI path should pick.
  workspace_id uuid not null references workspaces (id) on delete cascade,
  owner_id     uuid not null references auth.users (id) on delete cascade,

  -- An enum of one today. A column rather than a constant so adding a second
  -- provider later does not change the shape of the row; mirrored by
  -- `AI_PROVIDERS` in shared/constants.ts and `SetAiKeySchema` in shared/api.ts.
  provider     text not null check (provider in ('groq')),

  -- AES-GCM output, base64. The ceiling is generous rather than tight: it
  -- bounds a malicious write, and the real length is decided by the key the
  -- provider issued.
  ciphertext   text not null check (length(ciphertext) between 16 and 4000
                                    and ciphertext ~ '^[A-Za-z0-9+/]+=*$'),

  -- A FRESH 12-byte IV per encryption, base64. Stored beside the ciphertext
  -- because AES-GCM needs it to decrypt and it is not secret; reusing one
  -- across two encryptions under the same key is what actually breaks GCM.
  iv           text not null check (length(iv) between 8 and 64
                                    and iv ~ '^[A-Za-z0-9+/]+=*$'),

  -- The last four characters of the key, and nothing more, so Settings can
  -- show "...aB3d" and the teacher can tell which of their keys is here.
  -- Four is short enough to be useless to anyone who obtains it.
  hint         text not null check (length(hint) = 4),

  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),

  primary key (workspace_id, owner_id)
);

comment on table teacher_ai_keys is
  'A teacher''s own AI provider key, encrypted in the Worker under AI_KEY_SECRET. OWNER-ONLY BY DESIGN: unlike the four tables 0028 opened to the school owner, neither a Super Admin nor an administrator may read a row here. A key is a personal credential, not teacher work, and no role has a legitimate use for another person''s. Do not add a widening policy.';

comment on column teacher_ai_keys.ciphertext is
  'AES-GCM ciphertext, base64. The plaintext key never enters Postgres; see worker/crypto.ts.';

comment on column teacher_ai_keys.hint is
  'Last four characters of the key only, so the UI can identify it without holding it.';

-- `updated_at` is returned to the UI as "last changed", so it must be the
-- database that maintains it and not a route that might forget.
create trigger teacher_ai_keys_touch
  before update on teacher_ai_keys
  for each row execute function app_touch_updated_at();

-- ---------------------------------------------------------------------- RLS
--
-- CLAUDE.md rule 1, first half. `app_is_active_member(workspace_id)` appears in
-- every policy, so a suspended teacher's key stops being usable -- and stops
-- being readable -- on their next request, exactly as every other table in
-- 0006 behaves.
--
-- `owner_id = auth.uid()` appears in both USING and WITH CHECK on every write,
-- so a crafted PostgREST call cannot create a row under, or move a row to,
-- another teacher. The browser holds the public anon key and can reach
-- PostgREST directly, so this is the enforcement and the route is only the
-- front door.
alter table teacher_ai_keys enable row level security;

-- Forced as well, so a later migration running as the table owner cannot read
-- or rewrite these rows without saying so. The service role still bypasses, as
-- it does everywhere; it is confined to the admin and scheduled paths.
alter table teacher_ai_keys force row level security;

create policy teacher_ai_keys_select_own on teacher_ai_keys for select to authenticated
  using (app_is_active_member(workspace_id) and owner_id = auth.uid());

create policy teacher_ai_keys_insert_own on teacher_ai_keys for insert to authenticated
  with check (app_is_active_member(workspace_id) and owner_id = auth.uid());

create policy teacher_ai_keys_update_own on teacher_ai_keys for update to authenticated
  using (app_is_active_member(workspace_id) and owner_id = auth.uid())
  with check (app_is_active_member(workspace_id) and owner_id = auth.uid());

create policy teacher_ai_keys_delete_own on teacher_ai_keys for delete to authenticated
  using (app_is_active_member(workspace_id) and owner_id = auth.uid());

comment on policy teacher_ai_keys_select_own on teacher_ai_keys is
  'The ONLY select policy this table gets. There is deliberately no Super Admin or administrator equivalent, unlike the tables 0028 widened. See the table comment.';

-- ------------------------------------------------------------------- GRANTS
--
-- CLAUDE.md rule 1, second half, and the reason it is a rule: migrations
-- 0001-0009 had correct policies and no privileges, and every query in the
-- application failed with "permission denied for table ..." while every test
-- passed. RLS decides WHICH ROWS; a GRANT decides whether the statement may run
-- at all, and the two are independent.
--
-- 0010 does set `alter default privileges`, so this table would have inherited
-- the CRUD grant. Stating it explicitly anyway: the privilege model should be
-- readable in the diff that adds the table, not inferred from a default set
-- nineteen migrations earlier.
grant select, insert, update, delete on public.teacher_ai_keys to authenticated;

-- An unauthenticated visitor reads no application data, and least of all this.
revoke all on public.teacher_ai_keys from anon;

grant all on public.teacher_ai_keys to service_role;
