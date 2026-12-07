-- A teacher can stage a key before a production endpoint exists. Only a
-- credential explicitly verified for the approved endpoint can serve requests.
alter table public.teacher_ai_keys
  add column pending_verification boolean not null default false,
  add constraint teacher_ai_keys_pending_nvidia_check
    check (not pending_verification or provider = 'nvidia_production');
