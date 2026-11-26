# ADR-010: Rate limiting and quota accounting live in Postgres

**Status:** Accepted

## Context

The brief requires per-teacher and workspace-wide AI quota checks that "remain
correct when requests run concurrently", retries that cannot charge the free
quota twice, and rate limits on the API.

A Worker isolate has no shared memory, so an in-process counter is meaningless.
The usual answers are Workers KV (eventually consistent — wrong for a limit),
Durable Objects, or the native rate-limiting binding.

## Decision

Postgres, via `SECURITY DEFINER` functions in
[supabase/migrations/0005_operations.sql](../../supabase/migrations/0005_operations.sql):

- `app_rate_limit_hit` — a fixed window counter. The increment and the read are
  one `INSERT ... ON CONFLICT DO UPDATE ... RETURNING`, so two concurrent callers
  cannot both observe the same pre-increment value.
- `app_ai_reserve` — takes a per-workspace row lock (`SELECT ... FOR UPDATE`)
  before counting, so a limit cannot be crossed by interleaving. It also
  short-circuits on an existing idempotency key before any counting happens.
- `app_ai_complete` — records the outcome and writes the usage row.
- `app_claim_reminder` — a unique constraint on `(subscription, date)` means
  exactly one overlapping cron invocation sends each reminder.

## Alternatives considered

- **Workers KV.** Eventually consistent; a quota built on it can be exceeded.
- **Durable Objects.** Strongly consistent and a good fit, but adds a second
  stateful system to operate and reason about for a single school's volume.
- **The native rate-limit binding.** Useful, but does not solve AI quota
  accounting or idempotency, so it would be a second mechanism alongside this one.

## Consequences

Good:
- Correctness is provable and proven:
  [tests/integration/quota.test.ts](../../tests/integration/quota.test.ts) shows
  exactly 3 of 8 reservations allowed against a limit of 3, replay returning the
  stored response without a second usage row, and one winner among five
  overlapping reminder claims.
- One stateful system. The quota counter *is* the usage table, so they cannot drift.
- Quotas reset on the school's local date, not UTC midnight, which would roll over
  mid-afternoon in Asia/Kolkata.

Bad:
- Every rate-limit check is a database round trip. Acceptable at one school's
  volume; it would not be at scale.
- If the database is unreachable, rate limiting degrades open
  ([worker/ratelimit.ts](../../worker/ratelimit.ts) logs and allows) rather than
  locking everyone out. That is a deliberate availability choice, and it is the
  right one here only because the database being down already disables the API.
- A crashed request between reserve and complete leaves a `pending` row holding
  nothing; it expires after 24 hours via `app_prune_ephemeral`.
