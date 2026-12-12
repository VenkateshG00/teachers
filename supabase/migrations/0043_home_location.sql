-- 0043_home_location.sql — a teacher's own second location, beside the
-- school's (0042), for the weather shown in the header.
--
-- On `profiles`, not `workspaces`: this is personal, set by the teacher
-- herself from her own Settings, not by the office. Same shape as the
-- school's pair deliberately, so `src/components/LocationPicker.tsx` is one
-- component serving both, not two copies of the same search-and-pick form.
alter table profiles
  add column home_latitude       double precision check (home_latitude  between -90  and 90),
  add column home_longitude      double precision check (home_longitude between -180 and 180),
  add column home_location_label text not null default '' check (length(home_location_label) <= 120),
  add constraint profiles_home_location_pair
    check ((home_latitude is null) = (home_longitude is null));
