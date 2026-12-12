-- 0042_school_location.sql — a school's location, for the weather shown
-- beside the time-of-day greeting in the teacher header.
--
-- Nullable, and deliberately not required at onboarding: a school that never
-- sets one simply sees the greeting with no weather, not an error. Set from
-- School settings (an administrator, not a spend decision -- see
-- `UpdateSchoolSettingsSchema`), usually via the free Open-Meteo geocoding
-- search rather than typed by hand, but the two numbers are what is actually
-- stored and checked: the search result is not trusted blindly.
alter table workspaces
  add column latitude       double precision check (latitude  between -90  and 90),
  add column longitude      double precision check (longitude between -180 and 180),
  add column location_label text not null default '' check (length(location_label) <= 120),
  add constraint workspaces_location_pair
    check ((latitude is null) = (longitude is null));
