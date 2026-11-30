-- 0013_ai_fallback_provider.sql — a second provider to try when the first is
-- unavailable.
--
-- Why this shape, and not several keys for ONE provider.
--
-- The owner asked for four or five Groq API keys with automatic failover, so
-- that a spent limit on one key moves traffic to the next. That does not work,
-- and the reason is in Groq's own documentation:
--
--   "Rate limits apply at the organization level, not individual users."
--     — console.groq.com/docs/rate-limits
--   "The limit applies organization-wide across all API keys"
--     — console.groq.com/docs/spend-limits
--
-- Every key in one Groq account draws on one pool, so five keys share the same
-- 8,000 tokens per minute as one. Keys in SEPARATE accounts would have separate
-- pools, but Groq's Acceptable Use policy forbids exactly that: it prohibits
-- use "beyond published parameters, rate limits, or use limitations, including
-- by registering multiple accounts or orchestrating usage between multiple
-- organizations". So that is not built here.
--
-- What does work is a second PROVIDER. Groq and Google are different companies
-- with genuinely separate free tiers, and using both is ordinary use of each.
-- That gives the owner what they actually wanted — the assistant keeps working
-- when one provider is exhausted — without depending on a reading of someone
-- else's terms that would not survive scrutiny.
--
-- One fallback, not a chain: the build has two adapters, so one fallback is
-- total coverage. A list would be speculative structure (AGENTS.md rule 8) and
-- is a cheap change if a third adapter ever lands.

alter table workspaces
  add column ai_fallback_provider text
    check (ai_fallback_provider is null or ai_fallback_provider in ('groq', 'gemini'));

comment on column workspaces.ai_fallback_provider is
  'Tried once when the chosen provider reports its limit reached, or refuses the call for a key or capacity reason. Null disables failover. The Worker ignores a value whose key it does not hold, and never falls back to the provider already tried.';
