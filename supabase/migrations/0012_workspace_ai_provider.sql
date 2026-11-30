-- 0012_workspace_ai_provider.sql — let the Super Admin choose the AI provider.
--
-- Until now the provider was an environment variable, so changing it meant a
-- redeploy. The owner asked for it in admin settings, because more providers
-- (OpenAI, Claude, others) are expected and a school should be able to switch
-- without a developer.
--
-- Two things deliberately do NOT move into the database:
--
--   1. API KEYS. They stay Worker secrets. A key in a table is a key that
--      reaches a backup, an audit row, a /api/admin/settings response and
--      anybody with the service-role key — and this table is readable by every
--      active member through `workspaces_select` in 0006_rls.sql. The browser
--      receives only the Supabase URL, the anon key and the VAPID public key
--      (AGENTS.md rule 5), and that stays true.
--   2. WHICH PROVIDERS EXIST. The column is free text with a CHECK rather than
--      a Postgres enum, because the set of implemented adapters is a property
--      of the deployed Worker, not of the data. The Worker refuses a provider
--      it has no adapter for, and refuses one whose key is absent, so a stale
--      row cannot break generation — it degrades to "assistant unavailable"
--      with a reason the admin can see.
--
-- The default is 'groq': it has a free tier, which is what keeps the $0
-- operating budget true.

alter table workspaces
  add column ai_provider text not null default 'groq'
    check (ai_provider in ('groq', 'gemini')),
  -- Null means "the Worker's default for that provider", so switching provider
  -- does not require knowing a model name. A non-null value pins one.
  add column ai_model text
    check (ai_model is null or length(trim(ai_model)) between 1 and 120),
  -- Groq's reasoning models bill thinking against the same tokens-per-minute
  -- allowance as the answer, so this is the main lever on free-tier throughput.
  -- Null means the provider's own default.
  add column ai_reasoning_effort text
    check (ai_reasoning_effort is null or ai_reasoning_effort in ('low', 'medium', 'high'));

comment on column workspaces.ai_provider is
  'Which implemented AI adapter to use. The Worker rejects a provider it cannot serve or has no key for; it never silently falls back to a different one, because a fallback could move a school onto a paid provider without asking.';

comment on column workspaces.ai_model is
  'Pins a model, or null for the Worker default for the chosen provider.';
