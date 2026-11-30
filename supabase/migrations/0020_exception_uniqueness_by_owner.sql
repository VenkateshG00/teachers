-- 0020_exception_uniqueness_by_owner.sql — stop one teacher's exception
-- permanently blocking another's.
--
-- `exceptions_unique` was `(slot_id, original_date)` — global — while reads of
-- `period_exceptions` are owner-scoped. Those two facts together are a trap:
-- a row can exist that a teacher cannot see, cannot delete, and which makes
-- their own cancellation fail forever with "That already exists."
--
-- It was reachable before 0019 as a cross-teacher denial of service: the
-- insert policy only checks `owner_id = auth.uid()`, and a foreign key check
-- does not go through RLS, so teacher B could insert an exception owned by B
-- against teacher A's `slot_id`. A then could never cancel that period again.
--
-- 0019 turned it from an attack into an everyday accident: the office cancels
-- a period, and from that moment the teacher's own cancel button fails
-- against a row they cannot see. (The same commit's route bug meant the
-- office's row was invisible to everyone, which hid this — fixing one exposes
-- the other, which is why both are being fixed together.)
--
-- Scoping the constraint by owner makes the uniqueness mean what the reads
-- mean: one exception per teacher, per period, per date.

alter table period_exceptions
  drop constraint if exists exceptions_unique;

alter table period_exceptions
  add constraint exceptions_unique unique (owner_id, slot_id, original_date);

comment on constraint exceptions_unique on period_exceptions is
  'Scoped by owner because READS are. A global constraint let an invisible row block a teacher permanently.';
