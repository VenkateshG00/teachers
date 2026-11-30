/**
 * The planner: a week at a time, with the timetable import.
 *
 * Desktop gets the whole week as columns (the brief asks for the space to be used
 * for weekly planning); phones get a vertical list of days. Both read the same
 * resolved TeachingDay structures the server builds.
 */

import { useCallback, useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { api, downloadBlob } from '../lib/api.js';
import { useAppState } from '../lib/app-state.js';
import { useNavigate, useRoute } from '../lib/router.js';
import {
  Badge, Button, Callout, Card, Dialog, EmptyState, SelectField, SkeletonLines, TextField,
} from '../components/ui.js';
import { addDays, startOfWeek, todayInZone, formatTimeLabel, formatDateLabel, weekDates } from '../../shared/time.js';
import { WEEKDAYS, WEEKDAY_LABELS } from '../../shared/constants.js';
import { CALENDAR_DAY_KINDS } from '../../shared/day.js';
import type { ResolvedPeriod, TeachingDay } from '../../shared/day.js';

interface PreviewRow {
  row: number;
  valid: boolean;
  errors: string[];
  duplicate: boolean;
  willCreate: string[];
  data: { weekday: string | null; startTime: string; endTime: string; subject: string; grade: string; section: string };
}

interface PreviewResponse {
  previewId: string | null;
  rows: PreviewRow[];
  summary: { total: number; valid: number; duplicates: number; errors: number };
}

export function PlannerScreen(): ReactNode {
  const { config } = useAppState();
  const navigate = useNavigate();
  const route = useRoute();
  const timezone = config?.timezone ?? 'Asia/Kolkata';

  const [anchor, setAnchor] = useState(() => route.search.get('date') ?? todayInZone(timezone));
  const [days, setDays] = useState<TeachingDay[]>([]);
  const [subjects, setSubjects] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  /* ---------------------------------------------------- editing the timetable */
  const [classes, setClasses] = useState<{ id: string; label: string }[]>([]);
  const [subjectList, setSubjectList] = useState<{ id: string; name: string }[]>([]);
  /** The period a teacher has opened the actions dialog for. */
  const [acting, setActing] = useState<ResolvedPeriod | null>(null);
  const [addOpen, setAddOpen] = useState(false);
  const [holidayFor, setHolidayFor] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const [importOpen, setImportOpen] = useState(false);
  const [preview, setPreview] = useState<PreviewResponse | null>(null);
  const [importing, setImporting] = useState(false);
  const [importResult, setImportResult] = useState<string | null>(null);

  const week = weekDates(anchor);
  const from = week[0]!;
  const to = week[6]!;

  const load = useCallback(async (): Promise<void> => {
    setLoading(true);
    setError(null);
    try {
      const [schedule, subjectResponse, classResponse] = await Promise.all([
        api.get<{ days: TeachingDay[] }>(`/api/schedule?from=${from}&to=${to}`),
        api.get<{ subjects: { id: string; name: string }[] }>('/api/subjects'),
        // Needed to add a period at all: a slot requires both a class and a
        // subject, and neither can be typed as free text.
        /*
         * The field is `grade`, NOT `grade_label` -- see CLASS_FIELDS in
         * worker/routes/curriculum.ts. Declaring the response type by hand here
         * means TypeScript cannot check it against the server, so the name was
         * wrong once and every class in the picker read "undefined undefined".
         */
        api.get<{ classes: { id: string; name: string; grade: string; section: string }[] }>(
          '/api/classes',
        ),
      ]);
      setDays(schedule.days);
      setSubjects(Object.fromEntries(subjectResponse.subjects.map((s) => [s.id, s.name])));
      setSubjectList(subjectResponse.subjects);
      setClasses(
        classResponse.classes.map((c) => ({
          id: c.id,
          label: c.section ? `Class ${c.grade} ${c.section}` : `Class ${c.grade}`,
        })),
      );
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Could not load the week.');
    } finally {
      setLoading(false);
    }
  }, [from, to]);

  useEffect(() => {
    void load();
  }, [load]);

  /**
   * One wrapper for every edit, so each one reloads the week and reports its own
   * failure. Reloading rather than patching local state is deliberate: an
   * exception can move a period onto a different DAY, and the server owns the
   * rule that resolves recurrence, holidays and overrides into the week a
   * teacher sees (`shared/day.ts`). Re-deriving that in the client is how the
   * two drift apart.
   */
  const edit = async (work: () => Promise<unknown>): Promise<boolean> => {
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

  const uploadFile = async (file: File): Promise<void> => {
    setImporting(true);
    setImportResult(null);
    try {
      const response = await api.upload<PreviewResponse>('/api/imports/timetable/preview', file);
      setPreview(response);
    } catch (caught) {
      setImportResult(caught instanceof Error ? caught.message : 'Could not read that file.');
    } finally {
      setImporting(false);
    }
  };

  const commitImport = async (): Promise<void> => {
    if (!preview?.previewId) return;
    setImporting(true);
    try {
      const accepted = preview.rows.filter((r) => r.valid).map((r) => r.row);
      const result = await api.post<{
        createdSubjects: number; createdClasses: number; createdSlots: number; skipped: number;
      }>('/api/imports/timetable/commit', { previewId: preview.previewId, acceptRows: accepted });

      setImportResult(
        `Imported ${result.createdSlots} periods` +
          (result.createdSubjects ? `, created ${result.createdSubjects} subjects` : '') +
          (result.createdClasses ? `, created ${result.createdClasses} classes` : '') +
          (result.skipped ? `, skipped ${result.skipped} already present` : '') +
          '.',
      );
      setPreview(null);
      await load();
    } catch (caught) {
      setImportResult(caught instanceof Error ? caught.message : 'The import failed.');
    } finally {
      setImporting(false);
    }
  };

  return (
    <div className="stack">
      <div className="row-between">
        <div>
          <h1>Planner</h1>
          <p className="text-muted">
            {formatDateLabel(from, timezone)} – {formatDateLabel(to, timezone)}
          </p>
        </div>
        <div className="row-wrap no-print">
          <Button size="sm" onClick={() => setAnchor(addDays(startOfWeek(anchor), -7))}>
            ‹ Previous
          </Button>
          <Button size="sm" onClick={() => setAnchor(todayInZone(timezone))}>
            This week
          </Button>
          <Button size="sm" onClick={() => setAnchor(addDays(startOfWeek(anchor), 7))}>
            Next ›
          </Button>
        </div>
      </div>

      <div className="row-wrap no-print">
        <Button size="sm" variant="primary" onClick={() => setAddOpen(true)}>
          Add a period
        </Button>
        <Button size="sm" onClick={() => setImportOpen(true)}>
          Import a timetable
        </Button>
        <Button
          size="sm"
          variant="ghost"
          onClick={() =>
            void api
              .blob('/api/exports/timetable')
              .then((blob) => downloadBlob(blob, 'lessonwell-timetable.xlsx'))
          }
        >
          Export timetable
        </Button>
      </div>

      {error ? <Callout tone="danger">{error}</Callout> : null}
      {importResult ? <Callout tone="info">{importResult}</Callout> : null}

      {loading ? (
        <Card>
          <SkeletonLines count={6} />
        </Card>
      ) : days.every((d) => d.periods.length === 0) ? (
        <EmptyState
          title="No periods this week"
          body="Import your timetable from a spreadsheet, or add periods one at a time. Once your week is here, Today will show your next period and the lessons to prepare."
          action={
            <div className="row-wrap">
              <Button variant="primary" onClick={() => setAddOpen(true)}>
                Add a period
              </Button>
              <Button onClick={() => setImportOpen(true)}>Import a timetable</Button>
            </div>
          }
        />
      ) : (
        <div className="week-grid">
          {/* All seven days: Sunday is selectable as a teaching day in
              Admin, and slicing to six silently discarded its periods. */}
          {days.map((day) => (
            <div key={day.date} className={`week-day ${!day.isTeachingDay ? 'week-day-holiday' : ''}`}>
              <p className="week-day-header">{formatDateLabel(day.date, timezone)}</p>

              {day.calendarDay ? (
                <div className="row-wrap">
                  <Badge tone="neutral">{day.calendarDay.label}</Badge>
                  {/* Without this, a holiday on the wrong date was
                      unrecoverable: it removes the day's periods from the week
                      and from Today, and nothing could put them back. */}
                  <Button
                    size="sm"
                    variant="ghost"
                    className="no-print"
                    loading={busy}
                    onClick={() =>
                      void edit(() => api.delete(`/api/calendar/${day.date}`))
                    }
                  >
                    Not a holiday
                  </Button>
                </div>
              ) : (
                /* Marking a holiday is a Super Admin action server-side
                   (`POST /api/calendar` calls requireSuperAdmin), so a teacher
                   pressing it gets a clear refusal rather than a silent
                   no-op. */
                <Button
                  size="sm"
                  variant="ghost"
                  className="no-print"
                  onClick={() => {
                    setActionError(null);
                    setHolidayFor(day.date);
                  }}
                >
                  Mark a holiday
                </Button>
              )}

              {day.periods.length === 0 && day.isTeachingDay ? (
                <p className="text-sm text-muted">No periods</p>
              ) : null}

              {/*
                Cancelled periods are shown, struck through, rather than simply
                vanishing. A blank slot where a period used to be reads as a
                mistake; "cancelled" reads as a decision, and the server already
                carries them in `day.cancelled` for exactly this.
              */}
              {day.cancelled.length > 0 ? (
                <div className="stack-sm" style={{ marginTop: 'var(--space-2)' }}>
                  {day.cancelled.map((period) => (
                    <p key={period.key} className="text-sm text-muted">
                      <s>
                        {formatTimeLabel(period.startTime)} {subjects[period.subjectId] ?? 'Lesson'}
                      </s>{' '}
                      — {period.changed?.kind === 'moved' ? 'moved' : 'cancelled'}
                      {/*
                        Undo. Mis-cancel a period and it was struck through
                        forever: the route existed and the interface had no way
                        to name the exception it would delete. Absent for a
                        holiday, which is undone by un-marking the day — an
                        undo that deleted nothing would be worse than none.
                      */}
                      {period.changed?.exceptionId ? (
                        <>
                          {' '}
                          <Button
                            size="sm"
                            variant="ghost"
                            className="no-print"
                            loading={busy}
                            onClick={() =>
                              void edit(() =>
                                api.delete(`/api/exceptions/${period.changed!.exceptionId!}`),
                              )
                            }
                          >
                            Undo
                          </Button>
                        </>
                      ) : null}
                    </p>
                  ))}
                </div>
              ) : null}

              <div className="stack-sm" style={{ marginTop: 'var(--space-2)' }}>
                {day.periods.map((period) => (
                  /* A button cannot contain a button, so the plan action and the
                     edit action are siblings rather than nested. */
                  <div key={period.key} className="stack-sm">
                  <button
                    type="button"
                    className="period-row"
                    style={{ gridTemplateColumns: '1fr' }}
                    onClick={() => {
                      if (period.plan) navigate(`/lessons/${period.plan.lessonId}`);
                      else
                        navigate(
                          `/assistant?subject=${period.subjectId}&class=${period.classId}&period=${encodeURIComponent(period.key)}&date=${period.date}`,
                        );
                    }}
                  >
                    <span className="period-time">
                      {formatTimeLabel(period.startTime)}–{formatTimeLabel(period.endTime)}
                    </span>
                    <span className="period-row-title">
                      {subjects[period.subjectId] ?? 'Lesson'}
                    </span>
                    {period.plan ? (
                      <Badge tone={period.plan.status === 'approved' ? 'success' : 'warning'}>
                        {period.plan.lessonTitle.slice(0, 28)}
                      </Badge>
                    ) : (
                      <Badge tone="neutral">Plan it</Badge>
                    )}
                    {period.changed ? (
                      <span className="text-sm text-muted">
                        Moved from {period.changed.originalDate}
                      </span>
                    ) : null}
                  </button>
                  {/* Only a real recurring slot can be edited. An `extra`
                      period exists solely because an exception moved it here,
                      so it has no rule of its own to change. */}
                  {period.slotId ? (
                    <Button
                      size="sm"
                      variant="ghost"
                      className="no-print"
                      onClick={() => {
                        setActionError(null);
                        setActing(period);
                      }}
                    >
                      Change this period
                    </Button>
                  ) : null}
                  </div>
                ))}
              </div>
            </div>
          ))}
        </div>
      )}

      {/* ------------------------------------------------- add a period */}
      <AddPeriodDialog
        open={addOpen}
        busy={busy}
        error={actionError}
        classes={classes}
        subjects={subjectList}
        onClose={() => {
          setAddOpen(false);
          setActionError(null);
        }}
        onSubmit={async (payload) => {
          const ok = await edit(() => api.post('/api/slots', payload));
          if (ok) setAddOpen(false);
        }}
      />

      {/* --------------------------------- change one period, or its rule */}
      <PeriodActionsDialog
        period={acting}
        busy={busy}
        error={actionError}
        subjectName={acting ? (subjects[acting.subjectId] ?? 'Lesson') : ''}
        timezone={timezone}
        onClose={() => {
          setActing(null);
          setActionError(null);
        }}
        onCancelDate={async (period) => {
          const ok = await edit(() =>
            api.post('/api/exceptions', {
              slotId: period.slotId,
              originalDate: period.date,
              kind: 'cancelled',
            }),
          );
          if (ok) setActing(null);
        }}
        onMove={async (period, toDate, startTime, endTime) => {
          const ok = await edit(() =>
            api.post('/api/exceptions', {
              slotId: period.slotId,
              originalDate: period.date,
              kind: 'moved',
              movedToDate: toDate,
              // Sent only when the teacher changed them, so a plain move keeps
              // the period's usual time rather than silently rewriting it.
              movedToStartTime: startTime || null,
              movedToEndTime: endTime || null,
            }),
          );
          if (ok) setActing(null);
        }}
        onEditRule={async (period, patch) => {
          const ok = await edit(() => api.patch(`/api/slots/${period.slotId}`, patch));
          if (ok) setActing(null);
        }}
        onDeleteRule={async (period) => {
          const ok = await edit(() => api.delete(`/api/slots/${period.slotId}`));
          if (ok) setActing(null);
        }}
      />

      {/* ------------------------------------------------ mark a holiday */}
      <HolidayDialog
        date={holidayFor}
        busy={busy}
        error={actionError}
        onClose={() => {
          setHolidayFor(null);
          setActionError(null);
        }}
        onSubmit={async (date, kind, label) => {
          const ok = await edit(() => api.post('/api/calendar', { date, kind, label }));
          if (ok) setHolidayFor(null);
        }}
      />

      <Dialog
        title="Import a timetable"
        open={importOpen}
        onClose={() => {
          setImportOpen(false);
          setPreview(null);
        }}
        footer={
          preview ? (
            <>
              <Button variant="ghost" onClick={() => setPreview(null)}>
                Choose a different file
              </Button>
              <Button
                variant="primary"
                loading={importing}
                disabled={preview.summary.valid === 0}
                onClick={() => void commitImport()}
              >
                Import {preview.summary.valid} rows
              </Button>
            </>
          ) : null
        }
      >
        {!preview ? (
          <div className="stack">
            <p className="text-muted">
              Use the LessonWell template so the columns are recognised. Nothing is written until
              you review the rows and confirm.
            </p>
            <Button
              variant="ghost"
              onClick={() =>
                void api
                  .blob('/api/imports/timetable/template')
                  .then((blob) => downloadBlob(blob, 'lessonwell-timetable-template.xlsx'))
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
                  if (file) void uploadFile(file);
                }}
              />
              <span className="field-hint">Excel (.xlsx) or CSV, up to 2 MB.</span>
            </label>
            {importing ? <p className="text-muted">Reading the file…</p> : null}
          </div>
        ) : (
          <div className="stack">
            <Callout tone={preview.summary.errors > 0 ? 'warning' : 'info'}>
              {preview.summary.valid} of {preview.summary.total} rows will be imported.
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
                    <th scope="col">Period</th>
                    <th scope="col">Status</th>
                  </tr>
                </thead>
                <tbody>
                  {preview.rows.slice(0, 60).map((row) => (
                    <tr key={row.row}>
                      <td>{row.row}</td>
                      <td>
                        {row.data.weekday ?? '?'} {row.data.startTime}–{row.data.endTime}
                        <br />
                        <span className="text-sm text-muted">
                          {row.data.subject} · Grade {row.data.grade}
                          {row.data.section}
                        </span>
                      </td>
                      <td>
                        {row.valid ? (
                          <>
                            <Badge tone="success">Will import</Badge>
                            {row.willCreate.length > 0 ? (
                              <p className="text-sm text-muted">Creates {row.willCreate.join(', ')}</p>
                            ) : null}
                          </>
                        ) : row.duplicate ? (
                          <Badge tone="neutral">Already present</Badge>
                        ) : (
                          <>
                            <Badge tone="danger">Problem</Badge>
                            <ul className="text-sm">
                              {row.errors.map((e, i) => (
                                <li key={i}>{e}</li>
                              ))}
                            </ul>
                          </>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {preview.rows.length > 60 ? (
              <p className="text-sm text-muted">Showing the first 60 rows.</p>
            ) : null}
          </div>
        )}
      </Dialog>
    </div>
  );
}

/* ========================================================================== */
/* Dialogs                                                                     */
/*                                                                             */
/* Split out of PlannerScreen because each owns its own draft state. Keeping    */
/* that state inside the parent meant a half-typed period survived closing and  */
/* reopening the dialog; mounting on `open` discards it, which is what a        */
/* teacher expects from Cancel.                                                 */
/* ========================================================================== */

interface NewSlot {
  weekday: string;
  startTime: string;
  endTime: string;
  classId: string;
  subjectId: string;
  periodLabel: string;
  room: string | null;
}

function AddPeriodDialog({
  open,
  busy,
  error,
  classes,
  subjects,
  onClose,
  onSubmit,
}: {
  readonly open: boolean;
  readonly busy: boolean;
  readonly error: string | null;
  readonly classes: readonly { id: string; label: string }[];
  readonly subjects: readonly { id: string; name: string }[];
  readonly onClose: () => void;
  readonly onSubmit: (payload: NewSlot) => void | Promise<void>;
}): ReactNode {
  const [weekday, setWeekday] = useState<string>(WEEKDAYS[0]);
  const [startTime, setStartTime] = useState('09:30');
  const [endTime, setEndTime] = useState('10:10');
  const [classId, setClassId] = useState('');
  const [subjectId, setSubjectId] = useState('');
  const [periodLabel, setPeriodLabel] = useState('');
  const [room, setRoom] = useState('');

  // Both are required by the schema, and neither can be invented from a text
  // field, so say so instead of showing a form that cannot be submitted.
  const missingCatalog = classes.length === 0 || subjects.length === 0;
  const ready = Boolean(classId) && Boolean(subjectId) && startTime < endTime;

  return (
    <Dialog title="Add a period" open={open} onClose={onClose}>
      {error ? <Callout tone="danger">{error}</Callout> : null}

      {missingCatalog ? (
        <Callout tone="warning">
          A period needs a class and a subject.{' '}
          <a href="/curriculum">Add those first</a>.
        </Callout>
      ) : null}

      <SelectField
        label="Day of the week"
        value={weekday}
        options={WEEKDAYS.map((day) => ({ value: day, label: WEEKDAY_LABELS[day] }))}
        onChange={setWeekday}
        hint="This repeats every week. Use “Change this period” on a single day to cancel or move one occurrence."
      />
      <SelectField
        label="Class"
        value={classId}
        placeholder="Choose a class"
        options={classes.map((c) => ({ value: c.id, label: c.label }))}
        onChange={setClassId}
      />
      <SelectField
        label="Subject"
        value={subjectId}
        placeholder="Choose a subject"
        options={subjects.map((s) => ({ value: s.id, label: s.name }))}
        onChange={setSubjectId}
      />
      <div className="row-wrap">
        <TextField label="Starts" type="time" value={startTime} onChange={setStartTime} />
        <TextField
          label="Ends"
          type="time"
          value={endTime}
          onChange={setEndTime}
          error={startTime < endTime ? undefined : 'Must be after the start time.'}
        />
      </div>
      <TextField
        label="Period name (optional)"
        value={periodLabel}
        onChange={setPeriodLabel}
        hint="For example “Period 3”."
      />
      <TextField label="Room (optional)" value={room} onChange={setRoom} />

      <div className="row-wrap">
        <Button
          variant="primary"
          loading={busy}
          disabled={!ready || missingCatalog}
          onClick={() =>
            void onSubmit({
              weekday,
              startTime,
              endTime,
              classId,
              subjectId,
              periodLabel,
              room: room.trim() || null,
            })
          }
        >
          Add period
        </Button>
        <Button variant="ghost" onClick={onClose}>
          Cancel
        </Button>
      </div>
    </Dialog>
  );
}

function PeriodActionsDialog({
  period,
  busy,
  error,
  subjectName,
  timezone,
  onClose,
  onCancelDate,
  onMove,
  onEditRule,
  onDeleteRule,
}: {
  readonly period: ResolvedPeriod | null;
  readonly busy: boolean;
  readonly error: string | null;
  readonly subjectName: string;
  readonly timezone: string;
  readonly onClose: () => void;
  readonly onCancelDate: (period: ResolvedPeriod) => void | Promise<void>;
  readonly onMove: (
    period: ResolvedPeriod,
    toDate: string,
    startTime: string,
    endTime: string,
  ) => void | Promise<void>;
  readonly onEditRule: (
    period: ResolvedPeriod,
    patch: Record<string, unknown>,
  ) => void | Promise<void>;
  readonly onDeleteRule: (period: ResolvedPeriod) => void | Promise<void>;
}): ReactNode {
  const [moveTo, setMoveTo] = useState('');
  const [moveStart, setMoveStart] = useState('');
  const [moveEnd, setMoveEnd] = useState('');
  const [ruleStart, setRuleStart] = useState('');
  const [ruleEnd, setRuleEnd] = useState('');
  const [ruleRoom, setRuleRoom] = useState('');
  const [confirmDelete, setConfirmDelete] = useState(false);

  if (!period) return null;

  return (
    <Dialog
      title={`${subjectName} · ${formatTimeLabel(period.startTime)}`}
      open
      onClose={onClose}
    >
      {error ? <Callout tone="danger">{error}</Callout> : null}

      <Callout tone="info">
        This period repeats every week. Changes under “Just this day” affect only{' '}
        {formatDateLabel(period.date, timezone)}; changes under “Every week” affect the
        recurring period.
      </Callout>

      <Card title="Just this day">
        <Button
          loading={busy}
          onClick={() => void onCancelDate(period)}
        >
          Cancel this period on {formatDateLabel(period.date, timezone)}
        </Button>

        <div className="row-wrap" style={{ marginTop: 'var(--space-3)' }}>
          <TextField label="Move to date" type="date" value={moveTo} onChange={setMoveTo} />
          <TextField label="New start (optional)" type="time" value={moveStart} onChange={setMoveStart} />
          <TextField label="New end (optional)" type="time" value={moveEnd} onChange={setMoveEnd} />
        </div>
        <Button
          loading={busy}
          disabled={!moveTo}
          onClick={() => void onMove(period, moveTo, moveStart, moveEnd)}
        >
          Move this occurrence
        </Button>
      </Card>

      <Card title="Every week">
        <div className="row-wrap">
          <TextField
            label="Starts"
            type="time"
            value={ruleStart || period.startTime}
            onChange={setRuleStart}
          />
          <TextField
            label="Ends"
            type="time"
            value={ruleEnd || period.endTime}
            onChange={setRuleEnd}
          />
        </div>
        <TextField
          label="Room"
          value={ruleRoom || period.room || ''}
          onChange={setRuleRoom}
        />
        <Button
          loading={busy}
          onClick={() => {
            /* Only changed fields are sent. Posting the whole row back would
               let this form overwrite an edit made elsewhere with values it
               merely displayed. */
            const patch: Record<string, unknown> = {};
            if (ruleStart && ruleStart !== period.startTime) patch.startTime = ruleStart;
            if (ruleEnd && ruleEnd !== period.endTime) patch.endTime = ruleEnd;
            if (ruleRoom !== '' && ruleRoom !== (period.room ?? '')) patch.room = ruleRoom;
            if (Object.keys(patch).length === 0) {
              onClose();
              return;
            }
            void onEditRule(period, patch);
          }}
        >
          Save the weekly period
        </Button>

        <hr />
        {confirmDelete ? (
          <>
            <Callout tone="danger">
              This removes the period from every week, including dates already past. Lessons you
              have written are not deleted, but they will no longer be attached to a period.
            </Callout>
            <div className="row-wrap">
              <Button variant="danger" loading={busy} onClick={() => void onDeleteRule(period)}>
                Yes, delete it
              </Button>
              <Button variant="ghost" onClick={() => setConfirmDelete(false)}>
                Keep it
              </Button>
            </div>
          </>
        ) : (
          <Button variant="ghost" onClick={() => setConfirmDelete(true)}>
            Delete this period from every week
          </Button>
        )}
      </Card>
    </Dialog>
  );
}

function HolidayDialog({
  date,
  busy,
  error,
  onClose,
  onSubmit,
}: {
  readonly date: string | null;
  readonly busy: boolean;
  readonly error: string | null;
  readonly onClose: () => void;
  readonly onSubmit: (date: string, kind: string, label: string) => void | Promise<void>;
}): ReactNode {
  const [kind, setKind] = useState<string>(CALENDAR_DAY_KINDS[0]);
  const [label, setLabel] = useState('');

  if (!date) return null;

  return (
    <Dialog title={`Mark ${date}`} open onClose={onClose}>
      {error ? <Callout tone="danger">{error}</Callout> : null}
      <Callout tone="info">
        A holiday or non-teaching day removes that day&apos;s periods from the week and from
        Today. An event leaves the timetable as it is.
      </Callout>
      <SelectField
        label="Kind of day"
        value={kind}
        options={CALENDAR_DAY_KINDS.map((k) => ({ value: k, label: k.replace(/_/g, ' ') }))}
        onChange={setKind}
      />
      <TextField
        label="What to call it"
        value={label}
        onChange={setLabel}
        hint="Shown on the day, for example “Sankranti” or “Sports day”."
      />
      <div className="row-wrap">
        <Button
          variant="primary"
          loading={busy}
          disabled={!label.trim()}
          onClick={() => void onSubmit(date, kind, label.trim())}
        >
          Save
        </Button>
        <Button variant="ghost" onClick={onClose}>
          Cancel
        </Button>
      </div>
    </Dialog>
  );
}
