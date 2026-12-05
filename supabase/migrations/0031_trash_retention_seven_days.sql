-- 0031_trash_retention_seven_days.sql — the trash empties itself after 7 days,
-- not 30.
--
-- WHY A NEW MIGRATION RATHER THAN EDITING 0030. Migrations are immutable once
-- applied: `scripts/db-migrate.mjs` records a checksum per file and refuses to
-- re-run one whose contents have changed, specifically so the database and the
-- repository cannot silently disagree about what has been applied. 0030 is
-- already live on the hosted project, so the only honest way to change its
-- number is a later migration that replaces the function.
--
-- WHY THIS IS A FIXED NUMBER AND NOT A SCHOOL SETTING. The owner considered a
-- Super-Admin-configurable retention (7, 14 or 30 days, chosen per school) and
-- decided against it: one fixed number for every workspace, with no control to
-- build, no setting to explain, and nothing that could leave two schools
-- disagreeing about what "the trash" means. If a configurable retention is
-- wanted later, `app_trash_retention_days()` is already the single place every
-- caller reads from -- `app_trash_due`, `app_empty_trash`, and the four SELECT
-- policies' purge-window checks -- so the change would be contained to this one
-- function's body, exactly as this migration demonstrates.
--
-- WHY NOTHING ELSE IN 0030 NEEDS TO CHANGE. Every caller reads the day count
-- through this one function rather than a literal, specifically so this is
-- all a retention change ever has to touch. `app_trash_due`'s force-purge grace
-- period (`app_trash_retention_days() + 7`) and `app_empty_trash`'s back-date
-- (`app_trash_retention_days() + 1`) are both RELATIVE to this number, so they
-- move with it automatically: the grace period is still "a week past the
-- window", now 14 days total instead of 37.

create or replace function app_trash_retention_days()
returns integer
language sql
immutable
as $$ select 7 $$;

comment on function app_trash_retention_days() is
  'How long a teacher has to change their mind before the trash purges a row for good. Fixed at 7 days, the same for every workspace -- not a school setting. Changed from 30 by owner decision, migration 0031.';
