-- 0037_remove_nvidia.sql — NVIDIA is gone as a chat provider. Google Gemini
-- replaces it everywhere a teacher could pick a second provider alongside
-- Groq, and Gemini needs none of what NVIDIA needed: it runs on the school's
-- own shared `GEMINI_API_KEY` (the same simple model `AI_PROVIDERS` already
-- used for lesson/quiz generation), so there is no personal key, no
-- trial-vs-production split, and no "verify this saved key" step to keep.
--
-- Any row a teacher saved under 'nvidia' or 'nvidia_production' is deleted
-- first -- it decrypts under an AAD this codebase no longer computes for any
-- provider but 'groq' (see worker/crypto.ts), so it could never be read again
-- regardless. Keeping it around would just be ciphertext nobody can open.
delete from teacher_ai_keys where provider in ('nvidia', 'nvidia_production');

-- `pending_verification` only ever meant one thing: a production NVIDIA key
-- staged before the school's endpoint existed. With no production split left,
-- a key is either verified before it is saved or not saved at all (the Groq
-- path has always worked this way), so the column has nothing left to record.
alter table teacher_ai_keys
  drop constraint teacher_ai_keys_pending_nvidia_check,
  drop column pending_verification;

alter table teacher_ai_keys
  drop constraint teacher_ai_keys_provider_check,
  add constraint teacher_ai_keys_provider_check check (provider = 'groq');

comment on table teacher_ai_keys is
  'A teacher''s own Groq key, encrypted in the Worker under AI_KEY_SECRET. OWNER-ONLY BY DESIGN: unlike the four tables 0028 opened to the school owner, neither a Super Admin nor an administrator may read a row here. A key is a personal credential, not teacher work, and no role has a legitimate use for another person''s. Do not add a widening policy. Groq is the only provider here (0037) -- Gemini runs on the school''s own shared key and never needed a personal one.';
