-- Preserve trial credentials in their existing slot, separate from production keys.
alter table public.teacher_ai_keys
  drop constraint teacher_ai_keys_provider_check,
  add constraint teacher_ai_keys_provider_check
    check (provider in ('groq', 'nvidia', 'nvidia_production'));
