-- 0002_demo.sql — synthetic teaching content for one demo teacher.
--
-- Creates classes, a timetable, syllabus topics and a worked lesson so the app has
-- something real to show on first run, and so the automated tests have fixtures that
-- match what a teacher would actually have. All content is invented.
--
-- Takes the teacher's user id as a parameter because auth users are created by the
-- bootstrap script through the Supabase Admin API, not by SQL.

create or replace function app_seed_demo_teacher(
  p_workspace uuid,
  p_teacher   uuid
)
returns void
language plpgsql
security definer
set search_path = public, pg_catalog
as $$
declare
  v_maths    uuid;
  v_telugu   uuid;
  v_science  uuid;
  v_term     uuid;
  v_class_m  uuid;
  v_class_t  uuid;
  v_class_s  uuid;
  v_topic_m  uuid;
  v_topic_t  uuid;
  v_topic_s  uuid;
  v_tomorrow date := current_date + 1;
begin
  select id into v_maths   from subjects where workspace_id = p_workspace and code = 'maths';
  select id into v_telugu  from subjects where workspace_id = p_workspace and code = 'telugu';
  select id into v_science from subjects where workspace_id = p_workspace and code = 'science';
  select id into v_term    from terms    where workspace_id = p_workspace order by start_date limit 1;

  if v_maths is null then
    raise exception 'run app_seed_catalog() before app_seed_demo_teacher()';
  end if;

  -- ------------------------------------------------------------------ classes
  insert into classes (workspace_id, owner_id, subject_id, name, grade, section)
  values (p_workspace, p_teacher, v_maths, 'Class 6A Maths', '6', 'A')
  on conflict (workspace_id, owner_id, subject_id, grade, section) do nothing;
  select id into v_class_m from classes
   where workspace_id = p_workspace and owner_id = p_teacher and subject_id = v_maths
     and grade = '6' and section = 'A';

  insert into classes (workspace_id, owner_id, subject_id, name, grade, section)
  values (p_workspace, p_teacher, v_telugu, 'Class 6A Telugu', '6', 'A')
  on conflict (workspace_id, owner_id, subject_id, grade, section) do nothing;
  select id into v_class_t from classes
   where workspace_id = p_workspace and owner_id = p_teacher and subject_id = v_telugu
     and grade = '6' and section = 'A';

  insert into classes (workspace_id, owner_id, subject_id, name, grade, section)
  values (p_workspace, p_teacher, v_science, 'Class 7B Science', '7', 'B')
  on conflict (workspace_id, owner_id, subject_id, grade, section) do nothing;
  select id into v_class_s from classes
   where workspace_id = p_workspace and owner_id = p_teacher and subject_id = v_science
     and grade = '7' and section = 'B';

  -- ---------------------------------------------------------------- timetable
  -- A plain six-day week. Saturday is a teaching day, which is why the workspace
  -- default includes it; a school that does not teach Saturday turns it off in
  -- settings rather than needing a schema change.
  insert into schedule_slots
    (workspace_id, owner_id, class_id, subject_id, weekday, start_time, end_time, period_label, room)
  values
    (p_workspace, p_teacher, v_class_m, v_maths,   'monday',    '09:30', '10:10', 'Period 1', 'Room 6A'),
    (p_workspace, p_teacher, v_class_t, v_telugu,  'monday',    '10:15', '10:55', 'Period 2', 'Room 6A'),
    (p_workspace, p_teacher, v_class_s, v_science, 'monday',    '11:30', '12:10', 'Period 4', 'Lab 1'),
    (p_workspace, p_teacher, v_class_m, v_maths,   'tuesday',   '09:30', '10:10', 'Period 1', 'Room 6A'),
    (p_workspace, p_teacher, v_class_s, v_science, 'tuesday',   '11:30', '12:10', 'Period 4', 'Lab 1'),
    (p_workspace, p_teacher, v_class_m, v_maths,   'wednesday', '09:30', '10:10', 'Period 1', 'Room 6A'),
    (p_workspace, p_teacher, v_class_t, v_telugu,  'wednesday', '10:15', '10:55', 'Period 2', 'Room 6A'),
    (p_workspace, p_teacher, v_class_m, v_maths,   'thursday',  '09:30', '10:10', 'Period 1', 'Room 6A'),
    (p_workspace, p_teacher, v_class_s, v_science, 'thursday',  '11:30', '12:10', 'Period 4', 'Lab 1'),
    (p_workspace, p_teacher, v_class_t, v_telugu,  'friday',    '10:15', '10:55', 'Period 2', 'Room 6A'),
    (p_workspace, p_teacher, v_class_m, v_maths,   'friday',    '09:30', '10:10', 'Period 1', 'Room 6A'),
    (p_workspace, p_teacher, v_class_s, v_science, 'saturday',  '09:30', '10:10', 'Period 1', 'Lab 1')
  on conflict (workspace_id, owner_id, weekday, start_time, class_id) do nothing;

  -- ----------------------------------------------------------- syllabus topics
  insert into syllabus_topics
    (workspace_id, owner_id, subject_id, class_id, term_id, unit, title, title_te, objectives, sequence)
  values
    (p_workspace, p_teacher, v_maths, v_class_m, v_term, 'Unit 2 — Multiplication',
     'Multiplication as repeated addition', 'పునరావృత సంకలనంగా గుణకారం',
     '["Explain multiplication as equal groups","Write a multiplication sentence for a grouped picture","Use arrays to find a product"]'::jsonb, 1),
    (p_workspace, p_teacher, v_maths, v_class_m, v_term, 'Unit 2 — Multiplication',
     'Multiplication tables 2 to 5', '2 నుండి 5 వరకు ఎక్కాలు',
     '["Recall tables 2 to 5","Spot patterns in the 5 times table"]'::jsonb, 2),
    (p_workspace, p_teacher, v_telugu, v_class_t, v_term, 'Unit 1 — Reading',
     'Reading a short story aloud', 'చిన్న కథను చదవడం',
     '["Read a passage with correct pronunciation","Answer three comprehension questions"]'::jsonb, 1),
    (p_workspace, p_teacher, v_science, v_class_s, v_term, 'Unit 3 — Plants',
     'Parts of a plant and their functions', 'మొక్క భాగాలు మరియు వాటి విధులు',
     '["Name the main parts of a plant","Describe what each part does","Draw and label a plant"]'::jsonb, 1)
  on conflict do nothing;

  select id into v_topic_m from syllabus_topics
   where workspace_id = p_workspace and owner_id = p_teacher
     and title = 'Multiplication as repeated addition';
  select id into v_topic_t from syllabus_topics
   where workspace_id = p_workspace and owner_id = p_teacher
     and title = 'Reading a short story aloud';
  select id into v_topic_s from syllabus_topics
   where workspace_id = p_workspace and owner_id = p_teacher
     and title = 'Parts of a plant and their functions';

  -- ------------------------------------------------------------ sample lesson
  -- A fully formed, teacher-authored lesson (origin 'teacher' throughout — nothing
  -- here was generated, and it must not be labelled as if it were). It includes the
  -- grouped-items diagram the brief uses as its worked example, with numbers that
  -- agree with the caption so checkDiagramConsistency() passes.
  insert into lessons (
    workspace_id, owner_id, subject_id, class_id, topic_id, term_id,
    title, period_date, duration_minutes, status, body
  )
  values (
    p_workspace, p_teacher, v_maths, v_class_m, v_topic_m, v_term,
    'Multiplication as repeated addition', v_tomorrow, 40, 'approved',
    jsonb_build_object(
      'version', 1,
      'language', 'both',
      'sources', '[]'::jsonb,
      'assumptions', '[]'::jsonb,
      'sections', jsonb_build_object(
        'objectives', jsonb_build_object(
          'kind','objectives',
          'body', jsonb_build_object('en','','te',''),
          'items', jsonb_build_array(
            jsonb_build_object('en','Explain multiplication as equal groups.','te','గుణకారాన్ని సమాన గుంపులుగా వివరించడం.'),
            jsonb_build_object('en','Write a multiplication sentence for a grouped picture.','te','గుంపుల చిత్రానికి గుణకార వాక్యం రాయడం.')
          ),
          'diagrams','[]'::jsonb,'origin','teacher','revision',0,'generatedAt',null
        ),
        'materials', jsonb_build_object(
          'kind','materials',
          'body', jsonb_build_object('en','','te',''),
          'items', jsonb_build_array(
            jsonb_build_object('en','Blackboard and chalk','te','నల్లబల్ల మరియు సుద్ద'),
            jsonb_build_object('en','20 pencils or counters','te','20 పెన్సిళ్లు లేదా గణన వస్తువులు')
          ),
          'diagrams','[]'::jsonb,'origin','teacher','revision',0,'generatedAt',null
        ),
        'explanation', jsonb_build_object(
          'kind','explanation',
          'body', jsonb_build_object(
            'en','When we add the same number again and again, we can write it more quickly as multiplication. Three groups of four pencils is 4 + 4 + 4, which we write as 3 x 4 = 12.',
            'te','ఒకే సంఖ్యను మళ్లీ మళ్లీ కలిపినప్పుడు, దానిని గుణకారంగా త్వరగా రాయవచ్చు. నాలుగు పెన్సిళ్ల మూడు గుంపులు అంటే 4 + 4 + 4, దీనిని 3 x 4 = 12 అని రాస్తాం.'
          ),
          'items','[]'::jsonb,
          'diagrams', jsonb_build_array(
            jsonb_build_object(
              'kind','groups','caption','3 x 4 = 12',
              'groups',3,'perGroup',4,'total',12,'itemLabel','pencil'
            )
          ),
          'origin','teacher','revision',0,'generatedAt',null
        ),
        'board_examples', jsonb_build_object(
          'kind','board_examples',
          'body', jsonb_build_object('en','','te',''),
          'items', jsonb_build_array(
            jsonb_build_object('en','2 groups of 5 = 5 + 5 = 10, so 2 x 5 = 10.','te','5 యొక్క 2 గుంపులు = 5 + 5 = 10, కాబట్టి 2 x 5 = 10.'),
            jsonb_build_object('en','4 groups of 3 = 3 + 3 + 3 + 3 = 12, so 4 x 3 = 12.','te','3 యొక్క 4 గుంపులు = 3 + 3 + 3 + 3 = 12, కాబట్టి 4 x 3 = 12.')
          ),
          'diagrams', jsonb_build_array(
            jsonb_build_object('kind','array','caption','4 x 3 = 12','rows',4,'columns',3,'product',12,'itemLabel','dot')
          ),
          'origin','teacher','revision',0,'generatedAt',null
        ),
        'activity', jsonb_build_object(
          'kind','activity',
          'body', jsonb_build_object(
            'en','In pairs, pupils make equal groups with their pencils and say the multiplication sentence aloud. Ten minutes.',
            'te','జంటలుగా, పిల్లలు తమ పెన్సిళ్లతో సమాన గుంపులు చేసి గుణకార వాక్యాన్ని బిగ్గరగా చెబుతారు. పది నిమిషాలు.'
          ),
          'items','[]'::jsonb,'diagrams','[]'::jsonb,'origin','teacher','revision',0,'generatedAt',null
        ),
        'practice', jsonb_build_object(
          'kind','practice',
          'body', jsonb_build_object('en','','te',''),
          'items', jsonb_build_array(
            jsonb_build_object('en','Draw 2 groups of 6. Write the multiplication sentence.','te','6 యొక్క 2 గుంపులు గీయండి. గుణకార వాక్యం రాయండి.'),
            jsonb_build_object('en','Write 5 + 5 + 5 as a multiplication.','te','5 + 5 + 5 ను గుణకారంగా రాయండి.')
          ),
          'diagrams','[]'::jsonb,'origin','teacher','revision',0,'generatedAt',null
        ),
        'assessment', jsonb_build_object(
          'kind','assessment',
          'body', jsonb_build_object('en','','te',''),
          'items', jsonb_build_array(
            jsonb_build_object('en','2 x 6 = 12 — accept a drawing of two groups of six.','te','2 x 6 = 12 — ఆరు చొప్పున రెండు గుంపుల చిత్రాన్ని అంగీకరించండి.'),
            jsonb_build_object('en','5 + 5 + 5 = 3 x 5 = 15.','te','5 + 5 + 5 = 3 x 5 = 15.')
          ),
          'diagrams','[]'::jsonb,'origin','teacher','revision',0,'generatedAt',null
        ),
        'teacher_notes', jsonb_build_object(
          'kind','teacher_notes',
          'body', jsonb_build_object('en','','te',''),
          'items', jsonb_build_array(
            jsonb_build_object('en','Common error: pupils write 3 x 4 for four groups of three. Both give 12, so ask them to point at the groups in the picture rather than correcting the number.','te','సాధారణ తప్పు: మూడు చొప్పున నాలుగు గుంపులకు పిల్లలు 3 x 4 అని రాస్తారు. రెండూ 12 ఇస్తాయి, కాబట్టి సంఖ్యను సరిదిద్దే బదులు చిత్రంలో గుంపులను చూపమని అడగండి.')
          ),
          'diagrams','[]'::jsonb,'origin','teacher','revision',0,'generatedAt',null
        )
      )
    )
  )
  on conflict do nothing;

  -- ------------------------------------------------------------- sample tasks
  insert into tasks (workspace_id, owner_id, title, category, due_date, class_id, notes)
  values
    (p_workspace, p_teacher, 'Print multiplication worksheets for 6A', 'worksheet_prep',
     v_tomorrow, v_class_m, 'Twenty copies, single sided.'),
    (p_workspace, p_teacher, 'Collect plant samples for the Science activity', 'worksheet_prep',
     current_date + 3, v_class_s, ''),
    (p_workspace, p_teacher, 'Staff meeting — term planning', 'meeting',
     current_date + 5, null, '')
  on conflict do nothing;

  -- --------------------------------------------------------- sample class log
  insert into class_logs (
    workspace_id, owner_id, class_id, subject_id, topic_id, term_id, taught_on,
    what_was_taught, what_worked, common_mistakes, next_step
  )
  values (
    p_workspace, p_teacher, v_class_s, v_science, v_topic_s, v_term, current_date - 2,
    'Parts of a plant, with a labelled drawing on the board.',
    'The real leaf samples held attention far better than the drawing alone.',
    'Several pupils swapped stem and root in the labelling exercise.',
    'Open the next lesson with a quick stem-versus-root sorting task.'
  )
  on conflict do nothing;

  perform v_topic_t;  -- referenced for completeness; no seeded Telugu lesson yet
end;
$$;

revoke execute on function app_seed_demo_teacher(uuid, uuid) from public, authenticated, anon;
grant  execute on function app_seed_demo_teacher(uuid, uuid) to service_role;
