# ADR-003: Schedule rules store local `HH:MM`, not instants

**Status:** Accepted

## Context

A timetable says "Period 1 starts at 09:30". That is a wall-clock fact about a
school, not a point on the universal timeline. The school has one configurable
IANA timezone (initially `Asia/Kolkata`).

## Decision

`schedule_slots` stores a `weekday` and `time` columns. The workspace stores an
IANA `timezone`. Instants are computed on read by
[shared/time.ts](../../shared/time.ts).

## Alternatives considered

- **Store UTC instants per occurrence.** Would require materialising every period
  of the year, and rewriting rows whenever a school changed its timezone or a
  daylight-saving rule changed.
- **Store an offset instead of a zone name.** Breaks at every clock change.

## Consequences

Good:
- A daylight-saving transition changes nothing in the database. Asia/Kolkata has
  no DST, but the model is not specific to it, and
  [tests/unit/time.test.ts](../../tests/unit/time.test.ts) exercises
  `Europe/London` across a transition for exactly that reason.
- Changing the school timezone is a single-row update.

Bad:
- Every read must convert, so the conversion has to be correct. `Intl` provides
  zone-to-parts but not parts-to-zone, so `zonedInstant` inverts it numerically.
  That function is the most delicate code in the project and is tested
  hour-by-hour across a full day, including a half-hour offset.
- An ambiguous or skipped local time (a clock-change morning) resolves to the
  nearest valid instant rather than raising. A timetable must still render.
