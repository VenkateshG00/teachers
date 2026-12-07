-- Existing Groq rows keep their ciphertext and ownership policies.
alter table public.teacher_ai_keys
  drop constraint teacher_ai_keys_provider_check,
  add constraint teacher_ai_keys_provider_check check (provider in ('groq', 'nvidia')),
  drop constraint teacher_ai_keys_pkey,
  add primary key (workspace_id, owner_id, provider);
