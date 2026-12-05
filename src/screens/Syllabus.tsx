/**
 * The syllabus: what each class is meant to be taught, and how far through it is.
 *
 * Why this screen exists at all. The topics API had been there from the start,
 * but nothing in the interface created a topic — so three features were dead
 * behind it, and nobody could tell by looking:
 *
 *   - Review's "Syllabus coverage" card is computed from topics with
 *     `status === 'taught'`, over rows that could not exist, so it was
 *     permanently empty.
 *   - A carry-forward REQUIRES a topicId, so "carry this forward" was disabled
 *     on every After-class screen.
 *   - The Assistant's "Topic from your syllabus" picker never had options.
 *
 * Organised by GRADE first, 1 to 10, because that is how a school thinks and
 * because a teacher who takes Maths across four grades wants to see one grade's
 * sequence at a time, not every topic they own.
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import { api, downloadBlob } from '../lib/api.js';
import { useAppState } from '../lib/app-state.js';
import {
  Badge, Button, Callout, Card, Dialog, EmptyState, SelectField, SkeletonLines, TextArea,
  TextField,
} from '../components/ui.js';
import { GRADES, gradeLabel } from '../../shared/constants.js';

type TopicStatus = 'not_started' | 'in_progress' | 'taught' | 'needs_revision';

interface Topic {
  id: string;
  subject_id: string;
  class_id: string | null;
  term_id: string | null;
  unit: string;
  title: string;
  title_te: string;
  objectives: string[];
  sequence: number;
  status: TopicStatus;
}

interface ClassRow {
  id: string;
  name: string;
  grade: string;
  section: string;
  subject_id: string;
  archived: boolean;
}

interface Subject {
  id: string;
  name: string;
  name_te: string;
}

const STATUS_LABELS: Record<TopicStatus, string> = {
  not_started: 'Not started',
  in_progress: 'In progress',
  taught: 'Taught',
  needs_revision: 'Needs revision',
};

const STATUS_TONES: Record<TopicStatus, 'neutral' | 'info' | 'success' | 'warning'> = {
  not_started: 'neutral',
  in_progress: 'info',
  taught: 'success',
  needs_revision: 'warning',
};

/** The next status a single tap should move a topic to. */
const NEXT_STATUS: Record<TopicStatus, TopicStatus> = {
  not_started: 'in_progress',
  in_progress: 'taught',
  taught: 'needs_revision',
  needs_revision: 'taught',
};

/**
 * Every topic the teacher owns, in pages.
 *
 * `ListQuerySchema` caps `limit` at `LIMITS.pageSize` (100) and REJECTS a
 * larger value rather than clamping it — asking for 200 returned a 400 and the
 * screen showed "Could not load the syllabus", which is how this was found.
 * A school with ten grades and several subjects passes 100 topics easily, so
 * one page is not enough either.
 *
 * Bounded at `MAX_PAGES`: a syllabus that large is a data problem rather than a
 * teacher's plan, and an unbounded loop against a paginated endpoint is how a
 * screen hangs forever on a bad response.
 */
const MAX_PAGES = 6;

async function fetchAllTopics(): Promise<Topic[]> {
  const pageSize = 100;
  const collected: Topic[] = [];
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const response = await api.get<{ topics: Topic[] }>(
      `/api/topics?limit=${pageSize}&offset=${page * pageSize}`,
    );
    collected.push(...response.topics);
    // A short page means the end; asking again would return nothing.
    if (response.topics.length < pageSize) break;
  }
  return collected;
}

export function SyllabusScreen(): ReactNode {
  const { language } = useAppState();

  const [subjects, setSubjects] = useState<Subject[]>([]);
  const [classes, setClasses] = useState<ClassRow[]>([]);
  const [topics, setTopics] = useState<Topic[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [grade, setGrade] = useState<string>('');
  const [subjectId, setSubjectId] = useState<string>('');

  const [addOpen, setAddOpen] = useState(false);
  const [editing, setEditing] = useState<Topic | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const load = useCallback(async (): Promise<void> => {
    setLoading(true);
    setError(null);
    try {
      const [subjectResponse, classResponse, allTopics] = await Promise.all([
        api.get<{ subjects: Subject[] }>('/api/subjects'),
        api.get<{ classes: ClassRow[] }>('/api/classes'),
        fetchAllTopics(),
      ]);
      setSubjects(subjectResponse.subjects);
      setClasses(classResponse.classes.filter((c) => !c.archived));
      setTopics(allTopics);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Could not load the syllabus.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const act = async (key: string, work: () => Promise<unknown>): Promise<boolean> => {
    setBusy(key);
    setActionError(null);
    try {
      await work();
      await load();
      return true;
    } catch (caught) {
      setActionError(caught instanceof Error ? caught.message : 'Could not save that.');
      return false;
    } finally {
      setBusy(null);
    }
  };

  const subjectName = useCallback(
    (id: string): string => {
      const subject = subjects.find((s) => s.id === id);
      if (!subject) return 'Subject';
      // Telugu name when the teacher is working in Telugu and one exists.
      return language === 'te' && subject.name_te ? subject.name_te : subject.name;
    },
    [subjects, language],
  );

  /** Grades that actually have a class, so the picker is not mostly dead. */
  const gradesInUse = useMemo(() => {
    const used = new Set(classes.map((c) => c.grade));
    return GRADES.filter((g) => used.has(g));
  }, [classes]);

  const classIdsForFilter = useMemo(
    () =>
      new Set(
        classes
          .filter((c) => (!grade || c.grade === grade) && (!subjectId || c.subject_id === subjectId))
          .map((c) => c.id),
      ),
    [classes, grade, subjectId],
  );

  const visible = useMemo(() => {
    const filtered = topics.filter((t) => {
      if (subjectId && t.subject_id !== subjectId) return false;
      // A topic with no class is shown under every grade: it belongs to the
      // subject as a whole, and hiding it would make it unreachable.
      if (grade && t.class_id !== null && !classIdsForFilter.has(t.class_id)) return false;
      return true;
    });
    // Sequence is the teacher's own ordering; title breaks ties so the list is
    // stable rather than reshuffling on every reload.
    return [...filtered].sort((a, b) => a.sequence - b.sequence || a.title.localeCompare(b.title));
  }, [topics, grade, subjectId, classIdsForFilter]);

  /** The number Review reports, computed the same way, shown where it is edited. */
  const coverage = useMemo(() => {
    if (visible.length === 0) return null;
    const taught = visible.filter((t) => t.status === 'taught').length;
    return Math.round((taught / visible.length) * 100);
  }, [visible]);

  if (loading) {
    return (
      <div className="stack">
        <h1>Syllabus</h1>
        <Card><SkeletonLines count={5} /></Card>
      </div>
    );
  }

  if (error) {
    return (
      <div className="stack">
        <h1>Syllabus</h1>
        <Callout tone="danger">{error}</Callout>
        <Button onClick={() => void load()}>Try again</Button>
      </div>
    );
  }

  const noCatalog = subjects.length === 0 || classes.length === 0;

  return (
    <div className="stack">
      <div className="row-between">
        <h1>Syllabus</h1>
        {coverage !== null ? (
          <Badge tone={coverage >= 60 ? 'success' : 'info'}>{coverage}% taught</Badge>
        ) : null}
      </div>

      <p className="text-muted">
        What each class is meant to be taught, and how far through you are. Marking a topic taught
        is what fills the coverage figure on Review, and a topic is what “carry this forward”
        attaches to after a class.
      </p>

      {actionError ? <Callout tone="danger">{actionError}</Callout> : null}

      {noCatalog ? (
        <Callout tone="warning">
          A topic belongs to a subject, and usually to a class.{' '}
          <a href="/curriculum">Add those first</a>.
        </Callout>
      ) : null}

      <Card title="Show">
        <div className="row-wrap">
          <SelectField
            label="Class"
            value={grade}
            options={[
              { value: '', label: 'All classes' },
              ...GRADES.map((g) => ({
                value: g,
                label: gradeLabel(g) + (gradesInUse.includes(g) ? '' : ' — no class yet'),
                disabled: !gradesInUse.includes(g),
              })),
            ]}
            onChange={setGrade}
          />
          <SelectField
            label="Subject"
            value={subjectId}
            options={[
              { value: '', label: 'All subjects' },
              ...subjects.map((s) => ({ value: s.id, label: subjectName(s.id) })),
            ]}
            onChange={setSubjectId}
          />
        </div>
        <Button
          variant="primary"
          disabled={noCatalog}
          onClick={() => {
            setActionError(null);
            setAddOpen(true);
          }}
        >
          Add a topic
        </Button>
      </Card>

      <SyllabusImportCard disabled={noCatalog} onImported={() => void load()} />

      {visible.length === 0 ? (
        <EmptyState
          title={topics.length === 0 ? 'No topics yet' : 'Nothing matches that filter'}
          body={
            topics.length === 0
              ? 'Add the units and topics you plan to teach. Once they are here, Review can show how much of the syllabus you have covered, and after a class you can carry a topic forward to teach again.'
              : 'Try a different class or subject.'
          }
          action={
            topics.length === 0 ? (
              <Button variant="primary" disabled={noCatalog} onClick={() => setAddOpen(true)}>
                Add a topic
              </Button>
            ) : (
              <Button
                onClick={() => {
                  setGrade('');
                  setSubjectId('');
                }}
              >
                Clear the filter
              </Button>
            )
          }
        />
      ) : (
        <div className="stack">
          {groupByUnit(visible).map(([unit, rows]) => (
            <Card key={unit || '_'} title={unit || 'Topics'}>
              <div className="stack-sm">
                {rows.map((topic) => (
                  <div key={topic.id} className="row-between topic-row">
                    <div>
                      <p className="topic-title">
                        {topic.title}
                        {topic.title_te ? (
                          <span className="te text-muted"> · {topic.title_te}</span>
                        ) : null}
                      </p>
                      <p className="text-sm text-muted">
                        {subjectName(topic.subject_id)}
                        {topic.objectives.length > 0
                          ? ` · ${topic.objectives.length} objective${topic.objectives.length === 1 ? '' : 's'}`
                          : ''}
                      </p>
                    </div>
                    <div className="row-wrap">
                      {/* One tap moves progress, because this is the action a
                          teacher takes repeatedly and a dialog for it would be
                          friction on the thing that fills the coverage figure. */}
                      <Button
                        size="sm"
                        loading={busy === `status:${topic.id}`}
                        onClick={() =>
                          void act(`status:${topic.id}`, () =>
                            api.patch(`/api/topics/${topic.id}/progress`, {
                              status: NEXT_STATUS[topic.status],
                            }),
                          )
                        }
                      >
                        <Badge tone={STATUS_TONES[topic.status]}>
                          {STATUS_LABELS[topic.status]}
                        </Badge>
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => {
                          setActionError(null);
                          setEditing(topic);
                        }}
                      >
                        Edit
                      </Button>
                    </div>
                  </div>
                ))}
              </div>
            </Card>
          ))}
        </div>
      )}

      <TopicDialog
        open={addOpen}
        topic={null}
        busy={busy === 'create'}
        error={actionError}
        subjects={subjects}
        classes={classes}
        defaultGrade={grade}
        defaultSubjectId={subjectId}
        onClose={() => {
          setAddOpen(false);
          setActionError(null);
        }}
        onSubmit={async (payload) => {
          const ok = await act('create', () => api.post('/api/topics', payload));
          if (ok) setAddOpen(false);
        }}
      />

      <TopicDialog
        open={editing !== null}
        topic={editing}
        busy={busy === 'update'}
        error={actionError}
        subjects={subjects}
        classes={classes}
        defaultGrade={grade}
        defaultSubjectId={subjectId}
        onClose={() => {
          setEditing(null);
          setActionError(null);
        }}
        onSubmit={async (payload) => {
          if (!editing) return;
          // Subject is not editable on an existing topic: moving a topic between
          // subjects would detach the lessons already written against it.
          const { subjectId: _ignored, ...patch } = payload;
          const ok = await act('update', () => api.patch(`/api/topics/${editing.id}`, patch));
          if (ok) setEditing(null);
        }}
        onDelete={async () => {
          if (!editing) return;
          const ok = await act('update', () => api.delete(`/api/topics/${editing.id}`));
          if (ok) setEditing(null);
        }}
      />
    </div>
  );
}

/** Units in the order their first topic appears, so the teacher's sequence wins. */
function groupByUnit(topics: readonly Topic[]): [string, Topic[]][] {
  const groups = new Map<string, Topic[]>();
  for (const topic of topics) {
    const existing = groups.get(topic.unit);
    if (existing) existing.push(topic);
    else groups.set(topic.unit, [topic]);
  }
  return [...groups.entries()];
}

interface TopicPayload {
  subjectId: string;
  classId: string | null;
  unit: string;
  title: string;
  titleTe: string;
  objectives: string[];
  sequence: number;
}

function TopicDialog({
  open,
  topic,
  busy,
  error,
  subjects,
  classes,
  defaultGrade,
  defaultSubjectId,
  onClose,
  onSubmit,
  onDelete,
}: {
  readonly open: boolean;
  readonly topic: Topic | null;
  readonly busy: boolean;
  readonly error: string | null;
  readonly subjects: readonly Subject[];
  readonly classes: readonly ClassRow[];
  readonly defaultGrade: string;
  readonly defaultSubjectId: string;
  readonly onClose: () => void;
  readonly onSubmit: (payload: TopicPayload) => void | Promise<void>;
  readonly onDelete?: () => void | Promise<void>;
}): ReactNode {
  const [title, setTitle] = useState(topic?.title ?? '');
  const [titleTe, setTitleTe] = useState(topic?.title_te ?? '');
  const [unit, setUnit] = useState(topic?.unit ?? '');
  const [subjectId, setSubjectId] = useState(
    topic?.subject_id ?? defaultSubjectId ?? subjects[0]?.id ?? '',
  );
  const [classId, setClassId] = useState(topic?.class_id ?? '');
  const [sequence, setSequence] = useState(String(topic?.sequence ?? 0));
  const [objectivesText, setObjectivesText] = useState((topic?.objectives ?? []).join('\n'));
  const [confirmDelete, setConfirmDelete] = useState(false);

  if (!open) return null;

  // Only classes for the chosen subject can hold a topic for that subject.
  const eligible = classes.filter(
    (c) => (!subjectId || c.subject_id === subjectId) && (!defaultGrade || c.grade === defaultGrade),
  );

  const objectives = objectivesText
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(0, 10);

  return (
    <Dialog title={topic ? 'Edit topic' : 'Add a topic'} open onClose={onClose}>
      {error ? <Callout tone="danger">{error}</Callout> : null}

      <TextField
        label="Topic"
        value={title}
        onChange={setTitle}
        hint="What you would write in a register, for example “Photosynthesis”."
      />
      <TextField
        label="Topic in Telugu (optional)"
        value={titleTe}
        onChange={setTitleTe}
        /* `lang` rather than a class name: it tells the browser which language
           to shape and hyphenate, and a screen reader which voice to use. */
        lang="te"
      />
      <TextField
        label="Unit or chapter (optional)"
        value={unit}
        onChange={setUnit}
        hint="Topics are grouped under this. Leave it empty if you do not use units."
      />

      {topic ? (
        <Callout tone="info">
          The subject cannot be changed. Lessons you have already written are attached to this
          topic, and moving it to another subject would detach them.
        </Callout>
      ) : (
        <SelectField
          label="Subject"
          value={subjectId}
          placeholder="Choose a subject"
          options={subjects.map((s) => ({ value: s.id, label: s.name }))}
          onChange={(value) => {
            setSubjectId(value);
            // A class belongs to one subject, so the previous choice may no
            // longer be valid.
            setClassId('');
          }}
        />
      )}

      <SelectField
        label="Class (optional)"
        value={classId}
        options={[
          { value: '', label: 'The whole subject — every class' },
          ...eligible.map((c) => ({
            value: c.id,
            label: c.section ? `${gradeLabel(c.grade)} ${c.section}` : gradeLabel(c.grade),
          })),
        ]}
        onChange={setClassId}
        hint="Attach it to one class, or leave it on the subject so it shows for all of them."
      />

      <TextField
        label="Order"
        type="number"
        value={sequence}
        onChange={setSequence}
        hint="Lower numbers come first. Use it to put the syllabus in teaching order."
      />

      <TextArea
        label="Learning objectives (optional)"
        value={objectivesText}
        onChange={setObjectivesText}
        rows={4}
        hint={`One per line, up to 10.${objectives.length > 0 ? ` ${objectives.length} entered.` : ''}`}
      />

      <div className="row-wrap">
        <Button
          variant="primary"
          loading={busy}
          disabled={!title.trim() || !subjectId}
          onClick={() =>
            void onSubmit({
              subjectId,
              classId: classId || null,
              unit: unit.trim(),
              title: title.trim(),
              titleTe: titleTe.trim(),
              objectives,
              sequence: Number(sequence) || 0,
            })
          }
        >
          {topic ? 'Save topic' : 'Add topic'}
        </Button>
        <Button variant="ghost" onClick={onClose}>
          Cancel
        </Button>
      </div>

      {topic && onDelete ? (
        <>
          <hr />
          {confirmDelete ? (
            <>
              {/*
                Both halves of the old warning stopped being true with the
                trash (0030). The topic is recoverable for 30 days, and the
                `lessons.topic_id` ON DELETE SET NULL no longer fires -- nothing
                is actually deleted -- so a restored topic comes back with its
                lessons still attached to it.
              */}
              <Callout tone="info">
                This goes to your trash, with its coverage history. You can restore it for 30
                days, and your lessons stay attached to it in the meantime.
              </Callout>
              <div className="row-wrap">
                <Button variant="primary" loading={busy} onClick={() => void onDelete()}>
                  Move to trash
                </Button>
                <Button variant="ghost" onClick={() => setConfirmDelete(false)}>
                  Keep it
                </Button>
              </div>
            </>
          ) : (
            <Button variant="ghost" onClick={() => setConfirmDelete(true)}>
              Delete this topic
            </Button>
          )}
        </>
      ) : null}
    </Dialog>
  );
}

interface PreviewRow {
  row: number;
  valid: boolean;
  duplicate: boolean;
  errors: string[];
  willCreate: string[];
  data: { subject: string; grade: string; unit: string; title: string; sequence: number };
}

interface PreviewResponse {
  previewId: string | null;
  rows: PreviewRow[];
  summary: { total: number; valid: number; duplicates: number; errors: number };
}

/**
 * Importing a syllabus from a spreadsheet.
 *
 * WHY THIS EXISTS: the dialog above adds one topic at a time, and a teacher
 * entering a year's syllabus for several classes is looking at hundreds of
 * them. The timetable has had an importer since the first build; this is the
 * same shape, deliberately, so there is one thing to learn rather than two.
 *
 * Nothing is written until the teacher has seen the rows and pressed the
 * button. The preview is parsed and checked on the server, which is also where
 * the duplicate check happens — the client cannot see another teacher's topics
 * and must not try.
 */
function SyllabusImportCard({
  disabled,
  onImported,
}: {
  disabled: boolean;
  onImported: () => void;
}): ReactNode {
  const [open, setOpen] = useState(false);
  const [working, setWorking] = useState(false);
  const [preview, setPreview] = useState<PreviewResponse | null>(null);
  const [result, setResult] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);

  const upload = async (file: File): Promise<void> => {
    setWorking(true);
    setFailure(null);
    setResult(null);
    try {
      setPreview(await api.upload<PreviewResponse>('/api/imports/syllabus/preview', file));
    } catch (caught) {
      setFailure(caught instanceof Error ? caught.message : 'Could not read that file.');
    } finally {
      setWorking(false);
    }
  };

  const commit = async (): Promise<void> => {
    if (!preview?.previewId) return;
    setWorking(true);
    setFailure(null);
    try {
      const accepted = preview.rows.filter((r) => r.valid).map((r) => r.row);
      const response = await api.post<{
        requested: number;
        createdTopics: number;
        skipped: number;
      }>('/api/imports/syllabus/commit', {
        previewId: preview.previewId,
        acceptRows: accepted,
      });

      /*
       * `requested` is compared against what was written. Anything unaccounted
       * for is reported rather than swallowed: a teacher told "added 44
       * topics" when they asked for 500 can act on that, whereas a bare count
       * reads like success.
       */
      const unaccounted =
        response.requested - response.createdTopics - response.skipped;
      setResult(
        `Added ${response.createdTopics} topics` +
          (response.skipped ? `, skipped ${response.skipped} already there` : '') +
          '.' +
          (unaccounted > 0
            ? ` ${unaccounted} did not go in — import the file again to finish them off.`
            : ''),
      );
      setPreview(null);
      onImported();
    } catch (caught) {
      setFailure(caught instanceof Error ? caught.message : 'The import failed.');
    } finally {
      setWorking(false);
    }
  };

  if (!open) {
    return (
      <Card title="Import a syllabus">
        <p className="text-muted">
          Have your syllabus in a spreadsheet? Bring in a whole year at once instead of adding
          topics one by one.
        </p>
        {result ? <Callout tone="success">{result}</Callout> : null}
        <Button
          disabled={disabled}
          onClick={() => {
            setResult(null);
            setOpen(true);
          }}
        >
          Import from a spreadsheet
        </Button>
      </Card>
    );
  }

  return (
    <Card
      title="Import a syllabus"
      action={
        preview ? (
          <>
            <Button variant="ghost" onClick={() => setPreview(null)}>
              Choose a different file
            </Button>
            <Button
              variant="primary"
              loading={working}
              disabled={preview.summary.valid === 0}
              onClick={() => void commit()}
            >
              Add {preview.summary.valid} topics
            </Button>
          </>
        ) : (
          <Button
            variant="ghost"
            onClick={() => {
              setOpen(false);
              setFailure(null);
            }}
          >
            Cancel
          </Button>
        )
      }
    >
      {failure ? <Callout tone="danger">{failure}</Callout> : null}

      {!preview ? (
        <div className="stack">
          <p className="text-muted">
            Use the LessonWell template so the columns are recognised. Every subject in the file
            must already exist — that way a spelling mistake cannot quietly create a second
            &ldquo;Mathematics&rdquo;.
          </p>
          <Button
            variant="ghost"
            onClick={() =>
              void api
                .blob('/api/imports/syllabus/template')
                .then((blob) => downloadBlob(blob, 'lessonwell-syllabus-template.xlsx'))
                .catch(() => setFailure('Could not download the template.'))
            }
          >
            Download the template
          </Button>
          <label className="field">
            <span className="field-label">Choose your file</span>
            <input
              className="input"
              type="file"
              accept=".xlsx,.csv,text/csv"
              onChange={(event) => {
                const file = event.target.files?.[0];
                if (file) void upload(file);
              }}
            />
            <span className="field-hint">Excel (.xlsx) or CSV, up to 2 MB.</span>
          </label>
          {working ? <p className="text-muted">Reading the file…</p> : null}
        </div>
      ) : (
        <div className="stack">
          <Callout tone={preview.summary.errors > 0 ? 'warning' : 'info'}>
            {preview.summary.valid} of {preview.summary.total} rows will be added.
            {preview.summary.duplicates > 0
              ? ` ${preview.summary.duplicates} already exist and will be skipped.`
              : ''}
            {preview.summary.errors > 0 ? ` ${preview.summary.errors} have problems.` : ''}
          </Callout>

          <div className="table-scroll">
            <table className="table">
              <thead>
                <tr>
                  <th scope="col">Row</th>
                  <th scope="col">Topic</th>
                  <th scope="col">Status</th>
                </tr>
              </thead>
              <tbody>
                {preview.rows.slice(0, 80).map((row) => (
                  <tr key={row.row}>
                    <td>{row.row}</td>
                    <td>
                      {row.data.title || <span className="text-muted">(no topic)</span>}
                      <span className="text-sm text-muted">
                        {' '}
                        {row.data.subject}
                        {row.data.grade ? ` · ${gradeLabel(row.data.grade)}` : ''}
                        {row.data.unit ? ` · ${row.data.unit}` : ''}
                      </span>
                    </td>
                    <td>
                      {row.errors.length > 0 ? (
                        <Badge tone="danger">{row.errors.join(' ')}</Badge>
                      ) : row.duplicate ? (
                        <Badge tone="neutral">Already there</Badge>
                      ) : (
                        <Badge tone="success">
                          {row.willCreate.length > 0 ? row.willCreate.join('; ') : 'Will be added'}
                        </Badge>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {preview.rows.length > 80 ? (
            <p className="text-sm text-muted">
              Showing the first 80 of {preview.rows.length} rows. All of them will be imported.
            </p>
          ) : null}
        </div>
      )}
    </Card>
  );
}
