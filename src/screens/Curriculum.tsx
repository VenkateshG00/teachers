/**
 * Classes & subjects — managing the curriculum after onboarding.
 *
 * WHY THIS SCREEN EXISTS. Onboarding's step 2 is titled "Add your first class",
 * singular, and then it advances. `POST /api/classes` and `POST /api/subjects`
 * had exactly one caller each, both inside that wizard, which renders only
 * while `phase === 'needs_onboarding'`. So a teacher who takes five classes
 * finished setup with one and had no way to add the rest.
 *
 * Worse, the two screens that need a class both said so and sent the teacher
 * nowhere: Planner's "A period needs a class and a subject. Add those in
 * Administration first" and Syllabus's equivalent both pointed at a screen
 * whose four tabs are teachers, settings, usage and audit. The advice was a
 * dead end. Both now link here.
 *
 * THE THREE KINDS OF ROW, which is the whole model:
 *
 *   * A SHARED subject is the school's catalogue — one "Mathematics", not
 *     forty. `owner_id` is null, every member can see it, and only a Super
 *     Admin may add or change one. That is `subjects_admin_all`.
 *   * A PRIVATE subject is one teacher's own invention — "Robotics Club",
 *     "Olympiad Maths". It has an owner and, until 0022, only that owner could
 *     see it.
 *   * A CLASS is a subject taught to a grade and section, and it always belongs
 *     to one teacher. Two teachers each teaching Maths to class 6 have two
 *     classes, not one.
 *
 * THE EYE. A Super Admin can now READ every teacher's private subject, because
 * the person running the school needs to be able to answer "what is actually
 * being taught here". They still cannot rename, archive or delete one: that
 * stays with the owner. The toggle sends `?scope=all`, and it is off by default
 * so the ordinary view is the same one a teacher sees.
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import { api } from '../lib/api.js';
import { useMe } from '../lib/app-state.js';
import {
  Badge, Button, Callout, Card, Dialog, EmptyState, SelectField, SkeletonLines, TextField,
} from '../components/ui.js';
import { GRADES, gradeLabel, canAdminister } from '../../shared/constants.js';

interface Subject {
  id: string;
  code: string;
  name: string;
  name_te: string;
  colour: string;
  visibility: 'shared' | 'private';
  owner_id: string | null;
  archived: boolean;
}

interface ClassRow {
  id: string;
  name: string;
  grade: string;
  section: string;
  subject_id: string;
  owner_id: string;
  archived: boolean;
}

interface Teacher {
  user_id: string | null;
  invited_email: string;
  display_name?: string;
}

/** Turns a subject name into the slug the API requires, so nobody types one. */
function slugify(name: string): string {
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  // The pattern needs at least two characters starting with a letter or digit.
  return slug.length >= 2 ? slug : `subject-${Date.now().toString(36).slice(-4)}`;
}

export function CurriculumScreen(): ReactNode {
  const me = useMe();
  const isSuperAdmin = me.membership.role === 'super_admin';
  const isAdmin = canAdminister(me.membership.role);

  const [subjects, setSubjects] = useState<Subject[]>([]);
  const [classes, setClasses] = useState<ClassRow[]>([]);
  const [teachers, setTeachers] = useState<Teacher[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  /** The eye. Off by default, so the default view is a teacher's view. */
  const [showEveryones, setShowEveryones] = useState(false);
  const [showArchived, setShowArchived] = useState(false);

  const [subjectDialog, setSubjectDialog] = useState<'closed' | 'new' | Subject>('closed');
  const [classDialog, setClassDialog] = useState<'closed' | 'new' | ClassRow>('closed');

  const load = useCallback(async (): Promise<void> => {
    setLoading(true);
    setError(null);
    try {
      const scope = showEveryones && isSuperAdmin ? '?scope=all' : '';
      const archived = showArchived ? 'status=archived' : '';
      const [subjectResponse, classResponse] = await Promise.all([
        api.get<{ subjects: Subject[] }>(
          `/api/subjects${scope}${scope && archived ? '&' : archived ? '?' : ''}${archived}`,
        ),
        api.get<{ classes: ClassRow[] }>(`/api/classes${archived ? `?${archived}` : ''}`),
      ]);
      setSubjects(subjectResponse.subjects);
      setClasses(classResponse.classes);

      /*
       * Teacher names, so the eye can say WHOSE private subject this is rather
       * than showing a uuid. Only an administrator may list members, and the
       * request is allowed to fail without taking the screen down with it —
       * the names are a nicety, the subjects are the point.
       */
      if (isAdmin) {
        try {
          const people = await api.get<{ teachers: Teacher[] }>('/api/admin/teachers');
          setTeachers(people.teachers);
        } catch {
          setTeachers([]);
        }
      }
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Could not load the curriculum.');
    } finally {
      setLoading(false);
    }
  }, [showEveryones, showArchived, isSuperAdmin, isAdmin]);

  useEffect(() => {
    void load();
  }, [load]);

  /** One wrapper per change, so each reloads and reports its own failure. */
  const act = async (work: () => Promise<unknown>): Promise<boolean> => {
    setBusy(true);
    setActionError(null);
    try {
      await work();
      await load();
      return true;
    } catch (caught) {
      setActionError(caught instanceof Error ? caught.message : 'Could not save that change.');
      return false;
    } finally {
      setBusy(false);
    }
  };

  const teacherName = (userId: string | null): string => {
    if (!userId) return 'the school';
    if (userId === me.user.id) return 'you';
    const found = teachers.find((t) => t.user_id === userId);
    return found?.display_name || found?.invited_email || 'another teacher';
  };

  const sharedSubjects = useMemo(
    () => subjects.filter((s) => s.visibility === 'shared'),
    [subjects],
  );
  const myPrivate = useMemo(
    () => subjects.filter((s) => s.visibility === 'private' && s.owner_id === me.user.id),
    [subjects, me.user.id],
  );
  const othersPrivate = useMemo(
    () => subjects.filter((s) => s.visibility === 'private' && s.owner_id !== me.user.id),
    [subjects, me.user.id],
  );

  const subjectName = (id: string): string =>
    subjects.find((s) => s.id === id)?.name ?? 'an archived subject';

  /** Classes the teacher can actually teach, grouped by subject for the list. */
  const myClasses = useMemo(
    () => [...classes].sort((a, b) => a.grade.localeCompare(b.grade, undefined, { numeric: true })),
    [classes],
  );

  if (loading) {
    return (
      <div className="stack">
        <h1>Classes &amp; subjects</h1>
        <Card><SkeletonLines count={6} /></Card>
      </div>
    );
  }

  if (error) {
    return (
      <div className="stack">
        <h1>Classes &amp; subjects</h1>
        <Callout tone="danger">{error}</Callout>
        <Button onClick={() => void load()}>Try again</Button>
      </div>
    );
  }

  return (
    <div className="stack">
      <div className="row-between">
        <div>
          <h1>Classes &amp; subjects</h1>
          <p className="text-muted">
            A class is one subject taught to one grade. Add the classes you take, and any subject
            of your own that the school catalogue does not cover.
          </p>
        </div>
      </div>

      {actionError ? <Callout tone="danger">{actionError}</Callout> : null}

      {/* ------------------------------------------------------ my classes */}
      <Card
        title="Your classes"
        action={
          <Button
            variant="primary"
            size="sm"
            disabled={subjects.length === 0}
            onClick={() => {
              setActionError(null);
              setClassDialog('new');
            }}
          >
            Add a class
          </Button>
        }
      >
        {myClasses.length === 0 ? (
          <EmptyState
            title="No classes yet"
            body="Add each class you take. Every period on your timetable, every topic in your syllabus and every lesson you plan hangs off one of these."
            action={
              <Button
                variant="primary"
                disabled={subjects.length === 0}
                onClick={() => setClassDialog('new')}
              >
                Add a class
              </Button>
            }
          />
        ) : (
          <div className="table-scroll">
            <table className="table">
              <thead>
                <tr>
                  <th scope="col">Class</th>
                  <th scope="col">Subject</th>
                  <th scope="col">Name</th>
                  <th scope="col"><span className="sr-only">Actions</span></th>
                </tr>
              </thead>
              <tbody>
                {myClasses.map((row) => (
                  <tr key={row.id}>
                    <td>
                      {gradeLabel(row.grade)}
                      {row.section ? ` ${row.section}` : ''}
                      {row.archived ? <> <Badge tone="neutral">Archived</Badge></> : null}
                    </td>
                    <td>{subjectName(row.subject_id)}</td>
                    <td className="text-muted">{row.name}</td>
                    <td>
                      <Button size="sm" variant="ghost" onClick={() => setClassDialog(row)}>
                        Edit
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      {/* -------------------------------------------- the school catalogue */}
      <Card
        title="The school's subjects"
        action={
          isSuperAdmin ? (
            <Button
              size="sm"
              onClick={() => {
                setActionError(null);
                setSubjectDialog('new');
              }}
            >
              Add to the catalogue
            </Button>
          ) : null
        }
      >
        <p className="text-muted">
          {isSuperAdmin
            ? 'Everybody in the school can use these. One "Mathematics" serves every teacher who takes it.'
            : 'These are set up for the whole school. Ask the head if one is missing or misspelt.'}
        </p>
        <div className="row-wrap">
          {sharedSubjects.map((s) => (
            <span key={s.id} className="chip" style={{ borderColor: s.colour }}>
              {s.name}
              {s.name_te ? <span className="text-muted"> · {s.name_te}</span> : null}
              {s.archived ? <> <Badge tone="neutral">Archived</Badge></> : null}
              {isSuperAdmin ? (
                <Button size="sm" variant="ghost" onClick={() => setSubjectDialog(s)}>
                  Edit
                </Button>
              ) : null}
            </span>
          ))}
          {sharedSubjects.length === 0 ? (
            <p className="text-muted">The catalogue is empty.</p>
          ) : null}
        </div>
      </Card>

      {/* ------------------------------------------------ private subjects */}
      <Card
        title="Your own subjects"
        action={
          <Button
            size="sm"
            onClick={() => {
              setActionError(null);
              setSubjectDialog('new');
            }}
          >
            Add one of your own
          </Button>
        }
      >
        <p className="text-muted">
          Only you see these. Use one for something the school catalogue does not cover — a club,
          a remedial group, an olympiad batch.
          {isSuperAdmin ? ' As the head you can also see everyone else’s, below.' : ''}
        </p>
        {myPrivate.length === 0 ? (
          <p className="text-muted">You have none.</p>
        ) : (
          <div className="row-wrap">
            {myPrivate.map((s) => (
              <span key={s.id} className="chip" style={{ borderColor: s.colour }}>
                {s.name}
                {s.archived ? <> <Badge tone="neutral">Archived</Badge></> : null}
                <Button size="sm" variant="ghost" onClick={() => setSubjectDialog(s)}>
                  Edit
                </Button>
              </span>
            ))}
          </div>
        )}
      </Card>

      {/*
        The eye, for the Super Admin only.

        Read-only by design: the rows carry no Edit button, because
        `subjects_update_own` still requires the owner and a Super Admin
        pressing Edit would get a policy refusal. Showing a control that cannot
        work is the defect this whole screen was written to fix.
      */}
      {isSuperAdmin ? (
        <Card
          title="What everyone else has added"
          action={
            <Button
              size="sm"
              variant={showEveryones ? 'primary' : 'secondary'}
              onClick={() => setShowEveryones((on) => !on)}
            >
              <span aria-hidden="true">{showEveryones ? '👁' : '👁'}</span>{' '}
              {showEveryones ? 'Hide' : 'Show'} everyone&rsquo;s subjects
            </Button>
          }
        >
          {!showEveryones ? (
            <p className="text-muted">
              Teachers&rsquo; own subjects are private to them. As the head of the school you can
              look at what they are teaching; you cannot rename or remove it.
            </p>
          ) : othersPrivate.length === 0 ? (
            <p className="text-muted">No other teacher has added a subject of their own.</p>
          ) : (
            <div className="table-scroll">
              <table className="table">
                <thead>
                  <tr>
                    <th scope="col">Subject</th>
                    <th scope="col">Added by</th>
                  </tr>
                </thead>
                <tbody>
                  {othersPrivate.map((s) => (
                    <tr key={s.id}>
                      <td>
                        {s.name}
                        {s.name_te ? <span className="text-muted"> · {s.name_te}</span> : null}
                        {s.archived ? <> <Badge tone="neutral">Archived</Badge></> : null}
                      </td>
                      <td className="text-muted">{teacherName(s.owner_id)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>
      ) : null}

      <Card title="Show">
        <Button
          size="sm"
          variant={showArchived ? 'primary' : 'secondary'}
          onClick={() => setShowArchived((on) => !on)}
        >
          {showArchived ? 'Hide archived' : 'Include archived'}
        </Button>
        <p className="text-sm text-muted">
          Archiving keeps every lesson, result and report that refers to a class or subject. It
          only takes it out of the pickers, and it can be brought back.
        </p>
      </Card>

      {subjectDialog !== 'closed' ? (
        <SubjectDialog
          subject={subjectDialog === 'new' ? null : subjectDialog}
          canCreateShared={isSuperAdmin}
          busy={busy}
          onClose={() => setSubjectDialog('closed')}
          onSave={async (payload) => {
            const ok =
              subjectDialog === 'new'
                ? await act(() => api.post('/api/subjects', payload))
                : await act(() => api.patch(`/api/subjects/${subjectDialog.id}`, payload));
            if (ok) setSubjectDialog('closed');
          }}
        />
      ) : null}

      {classDialog !== 'closed' ? (
        <ClassDialog
          row={classDialog === 'new' ? null : classDialog}
          subjects={subjects.filter((s) => !s.archived)}
          busy={busy}
          onClose={() => setClassDialog('closed')}
          onSave={async (payload) => {
            const ok =
              classDialog === 'new'
                ? await act(() => api.post('/api/classes', payload))
                : await act(() => api.patch(`/api/classes/${classDialog.id}`, payload));
            if (ok) setClassDialog('closed');
          }}
        />
      ) : null}
    </div>
  );
}

/* ------------------------------------------------------------------ dialogs */

function SubjectDialog({
  subject,
  canCreateShared,
  busy,
  onClose,
  onSave,
}: {
  subject: Subject | null;
  canCreateShared: boolean;
  busy: boolean;
  onClose: () => void;
  onSave: (payload: Record<string, unknown>) => Promise<void>;
}): ReactNode {
  const [name, setName] = useState(subject?.name ?? '');
  const [nameTe, setNameTe] = useState(subject?.name_te ?? '');
  const [colour, setColour] = useState(subject?.colour ?? '#1f5f4f');
  const [shared, setShared] = useState(subject?.visibility === 'shared');

  const editing = subject !== null;

  return (
    <Dialog
      title={editing ? 'Edit subject' : 'Add a subject'}
      open
      onClose={onClose}
      footer={
        <>
          <Button
            variant="primary"
            loading={busy}
            disabled={name.trim().length === 0}
            onClick={() => {
              /*
               * `visibility` is sent only when CREATING. It is absent from the
               * patch on purpose: the table's `subjects_visibility_owner` CHECK
               * pairs visibility with owner_id, so flipping one without the
               * other is a constraint violation, and `UpdateSubjectSchema`
               * would carry it straight into one.
               */
              const payload: Record<string, unknown> = {
                name: name.trim(),
                nameTe: nameTe.trim(),
                colour,
              };
              if (!editing) {
                payload.code = slugify(name);
                payload.visibility = shared && canCreateShared ? 'shared' : 'private';
              }
              void onSave(payload);
            }}
          >
            Save
          </Button>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
        </>
      }
    >
      <TextField label="Name" value={name} onChange={setName} required />
      <TextField label="Name in Telugu" value={nameTe} onChange={setNameTe} lang="te" />
      <TextField label="Colour" type="color" value={colour} onChange={setColour} />

      {!editing && canCreateShared ? (
        <SelectField
          label="Who can use it"
          value={shared ? 'shared' : 'private'}
          onChange={(value) => setShared(value === 'shared')}
          options={[
            { value: 'shared', label: 'The whole school' },
            { value: 'private', label: 'Only me' },
          ]}
          hint="A school subject appears for every teacher. Keep it to yourself for a club or a small group."
        />
      ) : null}

      {editing && subject.visibility === 'shared' ? (
        <Callout tone="info">
          This is a school subject, so the change applies to every teacher who takes it.
        </Callout>
      ) : null}

      {editing ? (
        <Button
          variant={subject.archived ? 'secondary' : 'danger'}
          loading={busy}
          onClick={() => void onSave({ archived: !subject.archived })}
        >
          {subject.archived ? 'Bring this subject back' : 'Archive this subject'}
        </Button>
      ) : null}
    </Dialog>
  );
}

function ClassDialog({
  row,
  subjects,
  busy,
  onClose,
  onSave,
}: {
  row: ClassRow | null;
  subjects: Subject[];
  busy: boolean;
  onClose: () => void;
  onSave: (payload: Record<string, unknown>) => Promise<void>;
}): ReactNode {
  const [grade, setGrade] = useState(row?.grade ?? GRADES[0]);
  const [section, setSection] = useState(row?.section ?? '');
  const [subjectId, setSubjectId] = useState(row?.subject_id ?? subjects[0]?.id ?? '');
  const [name, setName] = useState(row?.name ?? '');

  const editing = row !== null;
  const subjectLabel = subjects.find((s) => s.id === subjectId)?.name ?? '';
  // A sensible default name, so nobody has to invent one: "Mathematics 6 A".
  const suggested = `${subjectLabel} ${gradeLabel(grade)}${section ? ` ${section}` : ''}`.trim();

  return (
    <Dialog
      title={editing ? 'Edit class' : 'Add a class'}
      open
      onClose={onClose}
      footer={
        <>
          <Button
            variant="primary"
            loading={busy}
            disabled={!subjectId || grade.trim().length === 0}
            onClick={() => {
              const payload: Record<string, unknown> = {
                name: (name.trim() || suggested).slice(0, 80),
                grade,
                section: section.trim(),
              };
              // `subjectId` only on create: a class carries lessons, topics and
              // results, and repointing it would move all of that history into
              // a subject it was never taught under.
              if (!editing) payload.subjectId = subjectId;
              void onSave(payload);
            }}
          >
            Save
          </Button>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
        </>
      }
    >
      {subjects.length === 0 ? (
        <Callout tone="warning">
          A class needs a subject. Add one above first.
        </Callout>
      ) : null}

      <SelectField
        label="Subject"
        value={subjectId}
        onChange={setSubjectId}
        disabled={editing}
        options={subjects.map((s) => ({
          value: s.id,
          label: s.visibility === 'shared' ? s.name : `${s.name} (yours)`,
        }))}
        hint={
          editing
            ? 'The subject cannot be changed. Lessons and results already refer to it; archive this class and make a new one instead.'
            : undefined
        }
      />
      <SelectField
        label="Class"
        value={grade}
        onChange={setGrade}
        options={GRADES.map((g) => ({ value: g, label: gradeLabel(g) }))}
      />
      <TextField
        label="Section"
        value={section}
        onChange={setSection}
        hint="A, B, or leave it blank if the class is not split."
        maxLength={20}
      />
      <TextField
        label="What to call it"
        value={name}
        onChange={setName}
        placeholder={suggested}
        hint="Leave it blank and it will be called the obvious thing."
        maxLength={80}
      />

      {editing ? (
        <Button
          variant={row.archived ? 'secondary' : 'danger'}
          loading={busy}
          onClick={() => void onSave({ archived: !row.archived })}
        >
          {row.archived ? 'Bring this class back' : 'Archive this class'}
        </Button>
      ) : null}
    </Dialog>
  );
}
