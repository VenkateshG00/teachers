/**
 * My lessons: every lesson this teacher has written, and the only place some of
 * them can be found at all.
 *
 * Why this screen exists. `GET /api/lessons` had no caller, and the only routes
 * into a lesson were a period link (Today, Planner) or a published library row
 * (Resources). Two kinds of lesson therefore became unreachable the moment the
 * teacher navigated away:
 *
 *   - one started from the Assistant opened from the navigation rather than from
 *     a period, which posts `periodKey: null`;
 *   - one whose period was later deleted — the Planner warns that "lessons you
 *     have written are not deleted, but they will no longer be attached to a
 *     period", and until now that meant they were lost.
 *
 * It is also the first caller of `DELETE /api/lessons/:id` and of
 * `POST /api/lessons/:id/copy`. The copy endpoint is the PRD's central reuse
 * case — the same lesson taught to the parallel section — and nothing in the
 * interface could reach it.
 *
 * Scoped to the teacher's own work, with no "shared with me" option. Migration
 * 0009 dropped `lessons_select_shared`, so `scope=shared` on this endpoint can
 * only ever return an empty list; a colleague's shared lesson is reached
 * through Resources, which reads the sanitised copy. Offering the filter here
 * would be a control that cannot work.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { api } from '../lib/api.js';

/*
 * `shortText(LIMITS.lessonTitleChars)` is max 200. A title over 193 characters
 * makes "... (copy)" 201, and `maxLength` on an input does not truncate a
 * programmatic initial value -- so the copy would 400 with a message that says
 * nothing about the title.
 */
const LESSON_TITLE_MAX = LIMITS.lessonTitleChars;
import { useAppState } from '../lib/app-state.js';
import { useNavigate } from '../lib/router.js';
import {
  Badge, Button, Callout, Card, Dialog, EmptyState, SelectField, SkeletonLines, TextField,
} from '../components/ui.js';
import { CONTENT_STATUSES, LIMITS, gradeLabel } from '../../shared/constants.js';
import type { ContentStatus } from '../../shared/constants.js';
import { formatRelativeDay } from '../lib/format.js';
import { todayInZone, zonedParts } from '../../shared/time.js';
import type { TeachingDay, ResolvedPeriod } from '../../shared/day.js';

/** Exactly the columns `LESSON_LIST_FIELDS` selects — nothing else is returned. */
interface LessonRow {
  id: string;
  title: string;
  subject_id: string;
  class_id: string | null;
  topic_id: string | null;
  term_id: string | null;
  period_key: string | null;
  period_date: string | null;
  duration_minutes: number;
  status: ContentStatus;
  version: number;
  updated_at: string;
}

interface Subject {
  id: string;
  name: string;
  name_te: string;
}

interface ClassRow {
  id: string;
  name: string;
  grade: string;
  section: string;
  subject_id: string;
  archived: boolean;
}

const STATUS_LABELS: Record<ContentStatus, string> = {
  draft: 'Draft',
  approved: 'Approved',
  archived: 'Archived',
};

const STATUS_TONES: Record<ContentStatus, 'neutral' | 'success' | 'warning'> = {
  // A draft is not a problem, but it is the one state that stops a lesson
  // reaching a class, so it is marked rather than left to blend in.
  draft: 'warning',
  approved: 'success',
  archived: 'neutral',
};

/**
 * `ListQuerySchema` caps `limit` at `LIMITS.pageSize` (100) and REJECTS a larger
 * value rather than clamping it, so a bigger page here would be a 400 and an
 * error message instead of a list. The endpoint returns no total, so "show
 * more" is driven by whether the last page came back full.
 */
const PAGE_SIZE = 50;

export function LessonsScreen(): ReactNode {
  const { config, language } = useAppState();
  const navigate = useNavigate();
  const timezone = config?.timezone ?? 'Asia/Kolkata';
  const today = todayInZone(timezone);

  const [subjects, setSubjects] = useState<Subject[]>([]);
  const [classes, setClasses] = useState<ClassRow[]>([]);
  const [lessons, setLessons] = useState<LessonRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [hasMore, setHasMore] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // What the teacher is typing, and the value actually sent. Separated so each
  // keystroke does not become a request.
  const [searchInput, setSearchInput] = useState('');
  const [search, setSearch] = useState('');
  const [status, setStatus] = useState<string>('');
  const [subjectId, setSubjectId] = useState<string>('');
  const [classId, setClassId] = useState<string>('');

  const [copying, setCopying] = useState<LessonRow | null>(null);
  const [removing, setRemoving] = useState<LessonRow | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [copied, setCopied] = useState<{ id: string; title: string } | null>(null);
  /*
   * The undo for a delete.
   *
   * Most mistakes are noticed within seconds, so the trash should be the safety
   * net rather than the first stop a teacher has to visit. There is no toast
   * component in this codebase -- `.toast` exists in base.css with nothing
   * rendering it -- and inventing one for this screen alone would be a new UI
   * concept nobody else uses. This is the same success-Callout-with-an-action
   * pattern `copied` above already uses two rows below, which also keeps the
   * message on screen until the teacher is done with it rather than taking the
   * Undo away on a timer.
   */
  const [trashed, setTrashed] = useState<{ id: string; title: string } | null>(null);
  const [restored, setRestored] = useState<string | null>(null);

  /*
   * Only the newest list request may write to state. Typing in the search box
   * fires overlapping requests, and without this an earlier, slower response
   * could land last and show results for a query the teacher has moved past.
   */
  const requestRef = useRef(0);

  useEffect(() => {
    const timer = setTimeout(() => setSearch(searchInput.trim()), 350);
    return () => clearTimeout(timer);
  }, [searchInput]);

  const queryString = useCallback(
    (offset: number): string => {
      const params = new URLSearchParams();
      params.set('limit', String(PAGE_SIZE));
      params.set('offset', String(offset));
      // `scope` defaults to 'mine' on the server, which adds the owner filter.
      if (status) params.set('status', status);
      if (subjectId) params.set('subjectId', subjectId);
      if (classId) params.set('classId', classId);
      // Matched against the title only — the body is not searched.
      if (search) params.set('search', search);
      return params.toString();
    },
    [status, subjectId, classId, search],
  );

  const loadCatalog = useCallback(async (): Promise<void> => {
    const [subjectResponse, classResponse] = await Promise.all([
      api.get<{ subjects: Subject[] }>('/api/subjects'),
      /*
         `status=archived` makes the route drop its `archived = false` filter and
         return every class, archived ones included. Without it a lesson or quiz
         still attached to a class the teacher has since archived showed NO class
         at all -- `classLabel` found no match and returned null -- which reads
         as data loss rather than as an archived class.
      */
      api.get<{ classes: ClassRow[] }>('/api/classes?status=archived&limit=100'),
    ]);
    setSubjects(subjectResponse.subjects);
    setClasses(classResponse.classes);
  }, []);

  const loadFirstPage = useCallback(async (): Promise<void> => {
    const ticket = (requestRef.current += 1);
    setLoading(true);
    setError(null);
    try {
      const response = await api.get<{ lessons: LessonRow[] }>(`/api/lessons?${queryString(0)}`);
      if (requestRef.current !== ticket) return;
      setLessons(response.lessons);
      setHasMore(response.lessons.length === PAGE_SIZE);
    } catch (caught) {
      if (requestRef.current !== ticket) return;
      setError(caught instanceof Error ? caught.message : 'Could not load your lessons.');
    } finally {
      if (requestRef.current === ticket) setLoading(false);
    }
  }, [queryString]);

  useEffect(() => {
    void loadFirstPage();
  }, [loadFirstPage]);

  useEffect(() => {
    void (async () => {
      try {
        await loadCatalog();
      } catch {
        // The catalogue only supplies names and filter options. A lesson list
        // without them is still usable, so this does not fail the screen.
      }
    })();
  }, [loadCatalog]);

  const showMore = async (): Promise<void> => {
    setLoadingMore(true);
    try {
      const response = await api.get<{ lessons: LessonRow[] }>(
        `/api/lessons?${queryString(lessons.length)}`,
      );
      setLessons((current) => [...current, ...response.lessons]);
      setHasMore(response.lessons.length === PAGE_SIZE);
    } catch (caught) {
      setActionError(caught instanceof Error ? caught.message : 'Could not load more lessons.');
    } finally {
      setLoadingMore(false);
    }
  };

  const act = async (key: string, work: () => Promise<unknown>): Promise<boolean> => {
    setBusy(key);
    setActionError(null);
    try {
      await work();
      await loadFirstPage();
      return true;
    } catch (caught) {
      setActionError(caught instanceof Error ? caught.message : 'Could not do that.');
      return false;
    } finally {
      setBusy(null);
    }
  };

  const subjectName = useCallback(
    (id: string): string => {
      const subject = subjects.find((s) => s.id === id);
      if (!subject) return 'Subject';
      return language === 'te' && subject.name_te ? subject.name_te : subject.name;
    },
    [subjects, language],
  );

  const classLabel = useCallback(
    (id: string | null): string | null => {
      if (!id) return null;
      const row = classes.find((c) => c.id === id);
      if (!row) return null;
      return row.section ? `${gradeLabel(row.grade)} ${row.section}` : gradeLabel(row.grade);
    },
    [classes],
  );

  /** Classes for the chosen subject, since a class belongs to exactly one. */
  const classOptions = useMemo(
    () => classes.filter((c) => !subjectId || c.subject_id === subjectId),
    [classes, subjectId],
  );

  const filtered = Boolean(search || status || subjectId || classId);

  const clearFilters = (): void => {
    setSearchInput('');
    setSearch('');
    setStatus('');
    setSubjectId('');
    setClassId('');
  };

  return (
    <div className="stack">
      <h1>My lessons</h1>

      <p className="text-muted">
        Every lesson you have written, including the ones that are not attached to a period. A
        lesson started from the Assistant without a period, or one whose period was later removed
        from your timetable, can only be found here.
      </p>

      {actionError ? <Callout tone="danger">{actionError}</Callout> : null}

      {trashed ? (
        <Callout tone="success">
          <div className="row-between">
            <span>
              Lesson moved to trash. <strong>{trashed.title}</strong> can be restored for the next
              30 days.
            </span>
            <Button
              size="sm"
              loading={busy === 'undo'}
              onClick={() => {
                void (async () => {
                  setBusy('undo');
                  setActionError(null);
                  try {
                    // The restore endpoint, not an undelete of our own: the
                    // UPDATE policy refuses a trashed row, so putting one back
                    // only happens through `app_restore_item`.
                    await api.post('/api/trash/restore', { kind: 'lesson', id: trashed.id });
                    setRestored(trashed.title);
                    setTrashed(null);
                    await loadFirstPage();
                  } catch (caught) {
                    setActionError(
                      caught instanceof Error
                        ? caught.message
                        : 'Could not put that lesson back. You will find it in the trash.',
                    );
                  } finally {
                    setBusy(null);
                  }
                })();
              }}
            >
              Undo
            </Button>
          </div>
        </Callout>
      ) : null}

      {restored ? (
        <Callout tone="success">
          <strong>{restored}</strong> is back, exactly as it was — an archived lesson comes back
          archived, not as a draft.
        </Callout>
      ) : null}

      {copied ? (
        <Callout tone="success">
          <div className="row-between">
            <span>
              Copied as <strong>{copied.title}</strong>. The copy is a draft, so approve it before
              you teach from it.
            </span>
            <Button size="sm" onClick={() => navigate(`/lessons/${copied.id}`)}>
              Open the copy
            </Button>
          </div>
        </Callout>
      ) : null}

      <Card title="Find a lesson">
        <TextField
          label="Search"
          value={searchInput}
          onChange={setSearchInput}
          placeholder="photosynthesis, fractions, …"
          hint="Matches the lesson title. The lesson's contents are not searched."
        />
        <div className="row-wrap">
          <SelectField
            label="Subject"
            value={subjectId}
            options={[
              { value: '', label: 'All subjects' },
              ...subjects.map((s) => ({ value: s.id, label: subjectName(s.id) })),
            ]}
            onChange={(value) => {
              setSubjectId(value);
              // The chosen class may belong to another subject.
              setClassId('');
            }}
          />
          <SelectField
            label="Class"
            value={classId}
            options={[
              { value: '', label: 'All classes' },
              ...classOptions.map((c) => ({
                value: c.id,
                label: `${classLabel(c.id) ?? c.name}${c.archived ? ' — archived' : ''}`,
              })),
            ]}
            onChange={setClassId}
            hint="A lesson with no class set is only shown under “All classes”."
          />
          <SelectField
            label="Status"
            value={status}
            options={[
              { value: '', label: 'Any status' },
              ...CONTENT_STATUSES.map((s) => ({ value: s, label: STATUS_LABELS[s] })),
            ]}
            onChange={setStatus}
          />
        </div>
        {filtered ? (
          <Button size="sm" variant="ghost" onClick={clearFilters}>
            Clear the filter
          </Button>
        ) : null}
      </Card>

      {loading ? (
        <Card>
          <SkeletonLines count={6} />
        </Card>
      ) : error ? (
        <Callout tone="danger">
          <div className="stack-sm">
            <p>{error}</p>
            <Button size="sm" onClick={() => void loadFirstPage()}>
              Try again
            </Button>
          </div>
        </Callout>
      ) : lessons.length === 0 ? (
        <EmptyState
          title={filtered ? 'Nothing matches that filter' : 'No lessons yet'}
          body={
            filtered
              ? 'Try a different subject, class or status, or clear the search.'
              : 'Write your first lesson in the Assistant — with its help or on your own — and it will be listed here.'
          }
          action={
            filtered ? (
              <Button onClick={clearFilters}>Clear the filter</Button>
            ) : (
              <Button variant="primary" onClick={() => navigate('/assistant')}>
                Go to the Assistant
              </Button>
            )
          }
        />
      ) : (
        <Card>
          <ul style={{ listStyle: 'none', paddingLeft: 0 }}>
            {lessons.map((lesson) => (
              <li
                key={lesson.id}
                className="row-between"
                style={{ padding: 'var(--space-3) 0', borderBottom: '1px solid var(--c-border)' }}
              >
                <div className="grow">
                  <strong>{lesson.title}</strong>
                  <br />
                  <span className="text-sm text-muted">
                    {subjectName(lesson.subject_id)}
                    {classLabel(lesson.class_id) ? ` · ${classLabel(lesson.class_id)}` : ''}
                    {` · ${lesson.duration_minutes} min`}
                    {lesson.period_date
                      ? ` · ${formatRelativeDay(lesson.period_date, today)}`
                      : ''}
                    {/* Said plainly, because this is exactly the lesson that
                        used to disappear and the teacher needs to know why it
                        is not on Today or in the Planner. */}
                    {lesson.period_key ? '' : ' · not attached to a period'}
                    {/* `updated_at` is a UTC instant, and the school day is
                        IST: slicing the string would call 01:00 IST
                        "yesterday". */}
                    {` · edited ${formatRelativeDay(
                      zonedParts(new Date(lesson.updated_at), timezone).date,
                      today,
                    )}`}
                  </span>
                </div>
                <div className="row-wrap">
                  <Badge tone={STATUS_TONES[lesson.status]}>{STATUS_LABELS[lesson.status]}</Badge>
                  <Button size="sm" onClick={() => navigate(`/lessons/${lesson.id}`)}>
                    Open
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => {
                      setActionError(null);
                      setCopied(null);
                      setCopying(lesson);
                    }}
                  >
                    Copy
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => {
                      setActionError(null);
                      // One notice at a time: an Undo for the lesson deleted a
                      // minute ago, left above a second delete, is an Undo for
                      // the wrong lesson.
                      setTrashed(null);
                      setRestored(null);
                      setRemoving(lesson);
                    }}
                  >
                    Delete
                  </Button>
                </div>
              </li>
            ))}
          </ul>
          {hasMore ? (
            <Button loading={loadingMore} onClick={() => void showMore()}>
              Show more
            </Button>
          ) : null}
        </Card>
      )}

      {copying ? (
        <CopyLessonDialog
          lesson={copying}
          subjectLabel={subjectName(copying.subject_id)}
          classes={classes}
          timezone={timezone}
          busy={busy === 'copy'}
          error={actionError}
          onClose={() => {
            setCopying(null);
            setActionError(null);
          }}
          onSubmit={async (payload) => {
            setBusy('copy');
            setActionError(null);
            try {
              const response = await api.post<{ lesson: { id: string; title: string } }>(
                `/api/lessons/${copying.id}/copy`,
                payload,
              );
              setCopying(null);
              setCopied({ id: response.lesson.id, title: response.lesson.title });
              await loadFirstPage();
            } catch (caught) {
              setActionError(
                caught instanceof Error ? caught.message : 'Could not copy that lesson.',
              );
            } finally {
              setBusy(null);
            }
          }}
        />
      ) : null}

      {removing ? (
        <DeleteLessonDialog
          lesson={removing}
          busy={busy}
          error={actionError}
          onClose={() => {
            setRemoving(null);
            setActionError(null);
          }}
          onArchive={async () => {
            const ok = await act('archive', () =>
              api.patch(`/api/lessons/${removing.id}`, {
                status: 'archived',
                // Optimistic concurrency is required by the route. The version
                // here came with the list row, so a lesson edited in another
                // tab since this page loaded is a 409 rather than an overwrite.
                expectedVersion: removing.version,
              }),
            );
            if (ok) setRemoving(null);
          }}
          onDelete={async () => {
            // Captured before the dialog closes: `removing` is cleared below
            // and the undo needs the id and the title afterwards.
            const { id, title } = removing;
            const ok = await act('delete', () => api.delete(`/api/lessons/${id}`));
            if (ok) {
              setRemoving(null);
              setTrashed({ id, title });
            }
          }}
        />
      ) : null}
    </div>
  );
}

interface CopyPayload {
  targetClassId: string | null;
  targetTermId: string | null;
  targetPeriodKey: string | null;
  targetPeriodDate: string | null;
  newTitle?: string;
}

/**
 * Copy to another class or date.
 *
 * The shape of this dialog is dictated by three things the server or the
 * database will refuse, so none of them can be offered:
 *
 *  - `lessons_period_unique` is a unique index on
 *    `(workspace_id, owner_id, period_key)`, so a period that already has a
 *    lesson cannot take a second one. Those periods are listed but disabled.
 *  - `lessons_period_pair` requires a date whenever a period key is set, so the
 *    period's own date is always sent with its key.
 *  - a class belongs to exactly one subject and a copy keeps the source's
 *    subject, so only classes for that subject are offered. Picking any other
 *    would write a row whose class and subject disagree, which nothing
 *    validates and every picker downstream would then misread.
 */
function CopyLessonDialog({
  lesson,
  subjectLabel,
  classes,
  timezone,
  busy,
  error,
  onClose,
  onSubmit,
}: {
  readonly lesson: LessonRow;
  readonly subjectLabel: string;
  readonly classes: readonly ClassRow[];
  readonly timezone: string;
  readonly busy: boolean;
  readonly error: string | null;
  readonly onClose: () => void;
  readonly onSubmit: (payload: CopyPayload) => void | Promise<void>;
}): ReactNode {
  const [title, setTitle] = useState(`${lesson.title} (copy)`.slice(0, LESSON_TITLE_MAX));
  const [date, setDate] = useState(lesson.period_date ?? todayInZone(timezone));
  const [periodKey, setPeriodKey] = useState('');
  const [classChoice, setClassChoice] = useState(lesson.class_id ?? '');
  const [periods, setPeriods] = useState<readonly ResolvedPeriod[] | null>(null);
  const [periodError, setPeriodError] = useState<string | null>(null);

  // The periods on the chosen date, so the copy can be attached to one and
  // therefore appear on Today and in the Planner. A lesson with a date but no
  // period key is placed nowhere: `/api/today` and `/api/schedule` key their
  // plans by `period_key` alone.
  useEffect(() => {
    let cancelled = false;
    setPeriods(null);
    setPeriodError(null);
    setPeriodKey('');
    // A date field can be cleared, and `/api/schedule` requires YYYY-MM-DD —
    // asking with an empty one is a 400 presented as a failure the teacher
    // cannot act on.
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      setPeriods([]);
      return undefined;
    }
    void (async () => {
      try {
        const response = await api.get<{ days: TeachingDay[] }>(
          `/api/schedule?from=${date}&to=${date}`,
        );
        if (cancelled) return;
        setPeriods(response.days[0]?.periods ?? []);
      } catch (caught) {
        if (cancelled) return;
        setPeriodError(
          caught instanceof Error ? caught.message : 'Could not read that day’s timetable.',
        );
        setPeriods([]);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [date]);

  const eligibleClasses = classes.filter(
    (c) => c.subject_id === lesson.subject_id && !c.archived,
  );

  // Only periods for the same subject: the copy keeps the source's subject, and
  // attaching it to a period for another subject would put a Science lesson in
  // a Maths period.
  const sameSubject = (periods ?? []).filter((p) => p.subjectId === lesson.subject_id);
  const chosen = sameSubject.find((p) => p.key === periodKey) ?? null;

  const classesById = new Map(classes.map((c) => [c.id, c]));
  const periodLabel = (period: ResolvedPeriod): string => {
    const row = classesById.get(period.classId);
    let where = 'class';
    if (row) where = row.section ? `${gradeLabel(row.grade)} ${row.section}` : gradeLabel(row.grade);
    const taken = period.plan ? ' — already has a lesson' : '';
    return `${period.startTime} ${period.periodLabel} · ${where}${taken}`;
  };

  return (
    <Dialog
      title="Copy this lesson"
      open
      onClose={onClose}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant="primary"
            loading={busy}
            onClick={() =>
              void onSubmit({
                // When a period is chosen its class wins, so the copy's class
                // and its period cannot disagree.
                targetClassId: chosen ? chosen.classId : classChoice || null,
                // Terms are not chosen here; the copy keeps the source's term.
                targetTermId: null,
                targetPeriodKey: chosen ? chosen.key : null,
                targetPeriodDate: chosen ? chosen.date : null,
                // `newTitle` is `shortText(...)`, which rejects an empty
                // string, so it is omitted rather than sent blank — the route
                // then appends "(copy)" itself.
                ...(title.trim() ? { newTitle: title.trim() } : {}),
              })
            }
          >
            Make the copy
          </Button>
        </>
      }
    >
      {error ? <Callout tone="danger">{error}</Callout> : null}

      <Callout tone="info">
        The copy is a new <strong>draft</strong> of its own, even though this lesson is{' '}
        {STATUS_LABELS[lesson.status].toLowerCase()}. Approval is not inherited: you approve the
        copy for its own class before anything reaches that class.
      </Callout>

      <TextField
        label="Title"
        value={title}
        onChange={setTitle}
        maxLength={200}
        hint="Leave it empty to use “original title (copy)”."
      />

      <TextField
        label="Date"
        type="date"
        value={date}
        onChange={setDate}
        hint={`Periods for ${subjectLabel} on this date can be picked below.`}
      />

      {periodError ? <Callout tone="warning">{periodError}</Callout> : null}

      <SelectField
        label="Period"
        value={periodKey}
        options={[
          { value: '', label: 'Do not attach it to a period' },
          ...sameSubject.map((p) => ({
            value: p.key,
            label: periodLabel(p),
            // One lesson per period per teacher is a unique index, so this
            // would be refused by the database rather than merely replaced.
            disabled: p.plan !== null,
          })),
        ]}
        onChange={setPeriodKey}
        hint={
          periods === null
            ? 'Reading your timetable…'
            : sameSubject.length === 0
              ? `You have no ${subjectLabel} period on that date.`
              : 'A copy with no period will not appear on Today or in the Planner — you will find it on this screen.'
        }
      />

      {chosen ? (
        <Callout tone="info">
          The copy will be attached to that period, and so will take its class.
        </Callout>
      ) : (
        <SelectField
          label="Class"
          value={classChoice}
          options={[
            { value: '', label: 'No class' },
            ...eligibleClasses.map((c) => ({
              value: c.id,
              label: c.section ? `${gradeLabel(c.grade)} ${c.section}` : gradeLabel(c.grade),
            })),
          ]}
          onChange={setClassChoice}
          hint={`Only your ${subjectLabel} classes can take a copy of a ${subjectLabel} lesson.`}
        />
      )}
    </Dialog>
  );
}

/**
 * Delete, with archiving offered beside it.
 *
 * `DELETE /api/lessons/:id` IS NO LONGER A HARD DELETE. Migration 0030 made it
 * set `deleted_at`, so the lesson leaves every screen but stays recoverable for
 * 30 days, and nothing cascades until the purge runs — which is why this dialog
 * no longer lists what is destroyed alongside it. The previous copy said "this
 * cannot be undone, and there is no recycle bin" and that it deleted "its file
 * attachments"; all three sentences became false in the same change, and a
 * warning that overstates the damage costs a teacher the archive they should
 * have chosen instead.
 *
 * Archiving is still offered, and still means something different: an archived
 * lesson stays in the lists under its own filter, where a trashed one does not.
 */
function DeleteLessonDialog({
  lesson,
  busy,
  error,
  onClose,
  onArchive,
  onDelete,
}: {
  readonly lesson: LessonRow;
  readonly busy: string | null;
  readonly error: string | null;
  readonly onClose: () => void;
  readonly onArchive: () => void | Promise<void>;
  readonly onDelete: () => void | Promise<void>;
}): ReactNode {
  return (
    <Dialog
      title="Move this lesson to the trash?"
      open
      onClose={onClose}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Keep it
          </Button>
          <Button variant="danger" loading={busy === 'delete'} onClick={() => void onDelete()}>
            Move to trash
          </Button>
        </>
      }
    >
      {error ? <Callout tone="danger">{error}</Callout> : null}

      <p>
        <strong>{lesson.title}</strong> goes to your trash. It leaves this screen, Today and the
        Planner straight away, and you can restore it from the trash for the next 30 days. After
        that it is removed for good.
      </p>
      <p className="text-sm text-muted">
        It goes with everything attached to it — what you wrote, its file attachments, and its entry
        in the school library if you published it, so a colleague it was shared with loses it too.
        All of that comes back with the lesson if you restore it. Quizzes, class logs and tasks you
        made alongside it stay where they are, and keep their link to this lesson.
      </p>

      {lesson.status === 'archived' ? null : (
        <Callout tone="info">
          <div className="stack-sm">
            <span>
              If you only want it out of the way, archive it instead. An archived lesson keeps
              everything and stays on this screen under the Archived filter. It can no longer be
              projected in Class Mode or printed for pupils, because Class Mode accepts approved
              lessons only.
            </span>
            <Button size="sm" loading={busy === 'archive'} onClick={() => void onArchive()}>
              Archive it instead
            </Button>
          </div>
        </Callout>
      )}
    </Dialog>
  );
}
