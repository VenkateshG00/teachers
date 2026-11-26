-- 0007_storage.sql — the private attachments bucket and its access rules.
--
-- Security checks 08, 21, 22 and 48. Three properties:
--   * The bucket is PRIVATE. There is no public URL for any object; the app serves
--     short-lived signed URLs created server-side.
--   * The object path is `<workspace_id>/<owner_id>/<attachment_id>`, all three
--     generated server-side. A user-supplied filename never enters a path, so there
--     is no traversal to attempt. The original name is kept in a metadata column.
--   * The policies below re-derive ownership from the path's second segment and
--     cross-check it against auth.uid(), so possession of a path is not authority.

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'attachments',
  'attachments',
  false,
  5242880,  -- 5 MB, matching LIMITS.attachmentBytes
  array['application/pdf', 'image/png', 'image/jpeg', 'image/webp']
)
on conflict (id) do update
  set public             = false,
      file_size_limit    = excluded.file_size_limit,
      allowed_mime_types = excluded.allowed_mime_types;

-- The workspace segment of the path, as a uuid, or null if the path is malformed.
create or replace function app_storage_workspace(p_name text)
returns uuid
language sql
immutable
as $$
  select case
    when split_part(p_name, '/', 1) ~ '^[0-9a-f-]{36}$'
    then split_part(p_name, '/', 1)::uuid
    else null
  end;
$$;

create or replace function app_storage_owner(p_name text)
returns uuid
language sql
immutable
as $$
  select case
    when split_part(p_name, '/', 2) ~ '^[0-9a-f-]{36}$'
    then split_part(p_name, '/', 2)::uuid
    else null
  end;
$$;

-- A teacher reads, writes and removes only objects under their own prefix, and only
-- while they are an active member of that workspace. A suspended teacher's signed
-- URLs stop being issued, and a direct storage call is refused here as well.
create policy attachments_select on storage.objects for select to authenticated
  using (
    bucket_id = 'attachments'
    and app_storage_owner(name) = auth.uid()
    and app_is_active_member(app_storage_workspace(name))
  );

create policy attachments_insert on storage.objects for insert to authenticated
  with check (
    bucket_id = 'attachments'
    and app_storage_owner(name) = auth.uid()
    and app_is_active_member(app_storage_workspace(name))
  );

create policy attachments_update on storage.objects for update to authenticated
  using (
    bucket_id = 'attachments'
    and app_storage_owner(name) = auth.uid()
    and app_is_active_member(app_storage_workspace(name))
  )
  with check (
    bucket_id = 'attachments'
    and app_storage_owner(name) = auth.uid()
    and app_is_active_member(app_storage_workspace(name))
  );

create policy attachments_delete on storage.objects for delete to authenticated
  using (
    bucket_id = 'attachments'
    and app_storage_owner(name) = auth.uid()
    and app_is_active_member(app_storage_workspace(name))
  );
