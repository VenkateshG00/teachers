-- 0001_catalog.sql — synthetic seed data.
--
-- Everything here is invented. There are no real schools, teachers, pupils or
-- contact details anywhere in this file (brief: "Use synthetic data and generic
-- teacher accounts in examples and tests").
--
-- The five seeded subjects are EXAMPLES, not a fixed list. They are ordinary rows in
-- `subjects` with nothing special about them, which is the point: a subject a teacher
-- creates in the UI an hour from now is indistinguishable in shape from these, so it
-- flows through planning, AI, quizzes, Class Mode, offline and export unchanged.
--
-- Seeding is a function rather than a flat script so that the bootstrap command and
-- the automated tests arrange identical fixtures, and so re-running it is a no-op.

create or replace function app_seed_catalog(p_workspace uuid)
returns void
language plpgsql
security definer
set search_path = public, pg_catalog
as $$
begin
  -- ----------------------------------------------------- shared subject catalog
  insert into subjects (workspace_id, owner_id, code, name, name_te, colour, visibility)
  values
    (p_workspace, null, 'maths',          'Mathematics',    'గణితం',        '#2563a8', 'shared'),
    (p_workspace, null, 'telugu',         'Telugu',         'తెలుగు',        '#b4541f', 'shared'),
    (p_workspace, null, 'english',        'English',        'ఇంగ్లీష్',       '#1f5f4f', 'shared'),
    (p_workspace, null, 'science',        'Science',        'విజ్ఞాన శాస్త్రం', '#4a7c2f', 'shared'),
    (p_workspace, null, 'social-studies', 'Social Studies', 'సాంఘిక శాస్త్రం', '#7a4f9c', 'shared')
  on conflict (workspace_id, code) do nothing;

  -- ------------------------------------------------------------------- terms
  insert into terms (workspace_id, name, start_date, end_date)
  values
    (p_workspace, 'Term 1', date_trunc('year', current_date)::date + 150,
                            date_trunc('year', current_date)::date + 268),
    (p_workspace, 'Term 2', date_trunc('year', current_date)::date + 269,
                            date_trunc('year', current_date)::date + 364),
    (p_workspace, 'Term 3', date_trunc('year', current_date)::date + 365,
                            date_trunc('year', current_date)::date + 480)
  on conflict (workspace_id, name) do nothing;

  -- ------------------------------------------------------------ board quotes
  -- Attribution is recorded where it is known and left empty otherwise, rather than
  -- guessed. An unattributed proverb is marked as such instead of being assigned
  -- to a plausible-sounding name.
  insert into quotes (workspace_id, text_en, text_te, attribution)
  values
    (p_workspace,
     'Tell me and I forget. Teach me and I remember. Involve me and I learn.',
     'చెబితే మరచిపోతాను. నేర్పితే గుర్తుంచుకుంటాను. పాల్గొంటే నేర్చుకుంటాను.',
     'Attributed to Benjamin Franklin'),
    (p_workspace,
     'A little learning every day builds a great deal over a year.',
     'ప్రతి రోజు కొద్దిగా నేర్చుకుంటే సంవత్సరంలో ఎంతో వస్తుంది.',
     'Traditional saying — source unknown'),
    (p_workspace,
     'Mistakes are proof that you are trying.',
     'తప్పులు మీరు ప్రయత్నిస్తున్నారని నిరూపిస్తాయి.',
     ''),
    (p_workspace,
     'Ask the question. It is shorter than staying confused.',
     'ప్రశ్న అడగండి. గందరగోళంలో ఉండటం కంటే అది తక్కువ సమయం తీసుకుంటుంది.',
     ''),
    (p_workspace,
     'What we learn with pleasure we never forget.',
     'ఆనందంగా నేర్చుకున్నది ఎప్పటికీ మరచిపోము.',
     'Attributed to Alfred Mercier')
  on conflict do nothing;

  -- -------------------------------------------------------- academic calendar
  -- A couple of synthetic non-teaching days so the Today screen's holiday state
  -- and the reminder sweep's skip logic are exercisable without waiting for one.
  insert into calendar_days (workspace_id, date, kind, label)
  values
    (p_workspace, current_date + 10, 'holiday',      'School holiday (sample)'),
    (p_workspace, current_date + 24, 'non_teaching', 'Staff training day (sample)'),
    (p_workspace, current_date + 31, 'event',        'Annual day rehearsal (sample)')
  on conflict (workspace_id, date) do nothing;
end;
$$;

revoke execute on function app_seed_catalog(uuid) from public, authenticated, anon;
grant  execute on function app_seed_catalog(uuid) to service_role;
