/**
 * The planner: a week at a time, with the timetable import.
 *
 * Desktop gets the whole week as columns (the brief asks for the space to be used
 * for weekly planning); phones get a vertical list of days. Both read the same
 * resolved TeachingDay structures the server builds.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { ApiClientError, api, downloadBlob } from '../lib/api.js';
import { useAppState, useMe } from '../lib/app-state.js';
import { assistantPathForPeriod } from '../lib/period-links.js';
import { HolidayDialog } from '../components/HolidayDialog.js';
import { Link, useNavigate, useRoute } from '../lib/router.js';
import {
  Badge, Button, Callout, Card, Dialog, EmptyState, SelectField, SkeletonLines, TextField,
} from '../components/ui.js';
import { addDays, startOfWeek, todayInZone, formatTimeLabel, formatDateLabel, isIsoDate, weekDates } from '../../shared/time.js';
import { WEEKDAYS, WEEKDAY_LABELS, canAdminister } from '../../shared/constants.js';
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
  const me = useMe();
  const navigate = useNavigate();
  const route = useRoute();
  const timezone = config?.timezone ?? 'Asia/Kolkata';
  /*
   * The planner is every teacher's screen, but the two holiday controls on it
   * are not: both calendar routes are behind `requireAdmin`. `canAdminister`
   * rather than a role comparison, because this school has three roles and the
   * two-way check was wrong in every place it was written out by hand.
   */
  const isAdmin = canAdminister(me.membership.role);

  const requestedDate = route.search.get('date');
  const requestedPeriod = route.search.get('period');
  const [anchor, setAnchor] = useState(() =>
    isIsoDate(requestedDate) ? requestedDate : todayInZone(timezone),
  );
  const [days, setDays] = useState<TeachingDay[]>([]);
  const [subjects, setSubjects] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const selectedHeading = useRef<HTMLHeadingElement>(null);

  /* ---------------------------------------------------- editing the timetable */
  const [classes, setClasses] = useState<{ id: string; label: string }[]>([]);
  const [subjectList, setSubjectList] = useState<{ id: string; name: string }[]>([]);
  /** The period a teacher has opened the actions dialog for. */
  const [acting, setActing] = useState<ResolvedPeriod | null>(null);
  const [addOpen, setAddOpen] = useState(false);
  /** The date a teacher is adding a one-off period to. Null when the dialog is shut. */
  const [extraFor, setExtraFor] = useState<string | null>(null);
  /** The key of the one-off period whose removal is awaiting a confirmation. */
  const [removingExtra, setRemovingExtra] = useState<string | null>(null);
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
  const inRequestedWeek = isIsoDate(requestedDate) && requestedDate >= from && requestedDate <= to;
  const showSelection = Boolean(requestedPeriod && inRequestedWeek && !loading && !error);
  const selectedPeriod = showSelection
    ? days
        .find((day) => day.date === requestedDate)
        ?.periods.find((period) => period.key === requestedPeriod)
    : undefined;

  useEffect(() => {
    if (selectedPeriod && document.activeElement === document.body) {
      selectedHeading.current?.focus({ preventScroll: true });
    }
  }, [selectedPeriod]);

  /*
   * Which date the toolbar's one-off period starts on: today when the week on
   * screen contains it, otherwise that week's first day. A teacher looking at
   * next week means next week, and a date field pre-filled with today would
   * quietly put the remedial class in the wrong one.
   */
  const todayHere = todayInZone(timezone);
  const extraDefaultDate = todayHere >= from && todayHere <= to ? todayHere : from;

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
      /*
       * Field messages first. The server's top-level `message` is one of a
       * fixed vocabulary — a clash with an existing period arrives as "That
       * already exists", which does not say WHICH period, while the field
       * message the route attached does.
       */
      const fields =
        caught instanceof ApiClientError ? Object.values(caught.fields).filter(Boolean) : [];
      setActionError(
        fields.length > 0
          ? fields.join(' ')
          : caught instanceof Error
            ? caught.message
            : 'Could not save that change.',
      );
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

      {selectedPeriod ? (
        <section className="card planner-selection" aria-labelledby="selected-period-heading">
          <div className="stack-sm">
            <div className="text-sm text-muted">Selected period</div>
            <h2 id="selected-period-heading" tabIndex={-1} ref={selectedHeading}>
              {subjects[selectedPeriod.subjectId] ?? 'Lesson'}
            </h2>
            <p className="text-sm text-muted">
              {[
                formatDateLabel(selectedPeriod.date, timezone),
                `${formatTimeLabel(selectedPeriod.startTime)}–${formatTimeLabel(selectedPeriod.endTime)}`,
                selectedPeriod.periodLabel,
                selectedPeriod.room,
              ]
                .filter(Boolean)
                .join(' · ')}
            </p>
          </div>
          <Link
            className="btn btn-primary"
            to={
              selectedPeriod.plan
                ? `/lessons/${selectedPeriod.plan.lessonId}`
                : assistantPathForPeriod(selectedPeriod)
            }
          >
            {selectedPeriod.plan ? 'Open lesson' : 'Draft this lesson'}
          </Link>
        </section>
      ) : showSelection ? (
        <Callout tone="info">
          This period is no longer scheduled at that time. Check the week below for changes.
        </Callout>
      ) : null}

      <div className="row-wrap no-print">
        <Button size="sm" variant="primary" onClick={() => setAddOpen(true)}>
          Add a period
        </Button>
        {/* A remedial class, a revision session, a make-up for a period that
            was lost: it belongs to one date and has no weekly rule, which is a
            different thing from the recurring period above. */}
        <Button
          size="sm"
          onClick={() => {
            setActionError(null);
            setExtraFor(extraDefaultDate);
          }}
        >
          Add a one-off period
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
      {/*
        `actionError` is rendered by whichever dialog is open — but the week
        itself has edit buttons too (Undo, Not a holiday, Remove this one-off
        period), and when one of those failed the message was set and shown
        nowhere. Only when no dialog is open, so it is never said twice.
      */}
      {actionError && !acting && !addOpen && !extraFor && !holidayFor ? (
        <Callout tone="danger">{actionError}</Callout>
      ) : null}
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
        <>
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
                      and from Today, and nothing could put them back. Behind
                      the same guard as marking one (`DELETE /api/calendar/:date`
                      is `requireAdmin` too), so the two stay consistent: a
                      teacher who cannot set a holiday cannot unset one either,
                      and is not offered the chance. */}
                  {isAdmin ? (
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
                  ) : null}
                </div>
              ) : isAdmin ? (
                /* `POST /api/calendar` is `requireAdmin` — it has been since
                   migration 0014, whatever an earlier version of this comment
                   claimed about requireSuperAdmin. Offering this button to all
                   three teachers made a control that could only ever produce a
                   403: two of them pressed it, filled in the dialog, and were
                   refused. The office reaches the same thing from the School
                   calendar panel at /office; a teacher is told so once, below
                   the week, rather than on every ordinary day. */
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
              ) : null}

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
                    className={selectedPeriod === period ? 'period-row planner-period-selected' : 'period-row'}
                    style={{ gridTemplateColumns: '1fr' }}
                    onClick={() => {
                      if (period.plan) navigate(`/lessons/${period.plan.lessonId}`);
                      else navigate(assistantPathForPeriod(period));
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
                    {/* Says which periods are not part of the weekly pattern,
                        and carries the teacher's own label when she gave one —
                        "Remedial", "Revision" — because nothing else in the
                        week shows `periodLabel`. */}
                    {period.source === 'extra' ? (
                      <Badge tone="info">{period.periodLabel || 'One-off'}</Badge>
                    ) : null}
                    {period.changed ? (
                      <span className="text-sm text-muted">
                        Moved from {period.changed.originalDate}
                      </span>
                    ) : null}
                  </button>
                  {/* Only a recurring slot has a weekly rule to change. A
                      one-off period belongs to its single date, so the action
                      it offers is removal, not editing. A period moved here by
                      an exception still carries its slot, so it takes the
                      first branch. */}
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
                  ) : removingExtra === period.key ? (
                    <>
                      {/* Confirmed, because a lesson may already be written
                          against this period: the lesson survives, but it
                          stops being attached to anything. */}
                      <Callout tone="danger">
                        Remove this one-off period? Any lesson you wrote for it is kept, but it
                        will no longer be attached to a period.
                      </Callout>
                      <div className="row-wrap no-print">
                        <Button
                          size="sm"
                          variant="danger"
                          loading={busy}
                          onClick={() =>
                            void edit(() =>
                              /* `extra:<id>` from shared/day.ts — the id after
                                 the prefix is the `extra_periods` row. */
                              api.delete(`/api/extra-periods/${period.key.slice('extra:'.length)}`),
                            ).then((ok) => {
                              if (ok) setRemovingExtra(null);
                            })
                          }
                        >
                          Yes, remove it
                        </Button>
                        <Button size="sm" variant="ghost" onClick={() => setRemovingExtra(null)}>
                          Keep it
                        </Button>
                      </div>
                    </>
                  ) : (
                    <Button
                      size="sm"
                      variant="ghost"
                      className="no-print"
                      onClick={() => {
                        setActionError(null);
                        setRemovingExtra(period.key);
                      }}
                    >
                      Remove this one-off period
                    </Button>
                  )}
                  </div>
                ))}
              </div>

              {/* Adding to THIS date, which is the whole point of a one-off
                  period: the dialog opens with the day already chosen rather
                  than asking a teacher to retype a date she just clicked. */}
              <Button
                size="sm"
                variant="ghost"
                className="no-print"
                onClick={() => {
                  setActionError(null);
                  setExtraFor(day.date);
                }}
              >
                + One-off period
              </Button>
            </div>
          ))}
        </div>
        {/*
          Hiding the holiday button from a teacher would otherwise leave her
          with no answer at all when Diwali is missing from the week — the
          commonest reason she wanted it. One quiet line under the week, once,
          names who can do it; putting it in each day's cell would repeat it
          seven times on a screen a teacher opens several times a day.
        */}
        {!isAdmin ? (
          <p className="text-sm text-muted no-print">
            Holidays are set by the school office. Ask them to add it and your week will update.
          </p>
        ) : null}
        </>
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

      {/* ---------------------------------------- add a one-off period */}
      <AddExtraPeriodDialog
        /* Keyed on the date so the component REMOUNTS when another day is
           clicked. Without it the draft state — including the date field, which
           is seeded from this prop — would be initialised once, while the
           dialog was shut and the date was null, and never again. */
        key={extraFor ?? 'closed'}
        date={extraFor}
        busy={busy}
        error={actionError}
        timezone={timezone}
        classes={classes}
        subjects={subjectList}
        onClose={() => {
          setExtraFor(null);
          setActionError(null);
        }}
        onSubmit={async (payload) => {
          const ok = await edit(() => api.post('/api/extra-periods', payload));
          if (!ok) return;
          setExtraFor(null);
          /*
           * Follow the date. The field is editable, so a teacher can enter one
           * in another week — and the period would then be saved and nowhere
           * on screen, which reads as a failure. Moving the anchor refetches
           * only when the week actually changes, because `load` depends on the
           * week's first and last dates rather than on the anchor.
           */
          setAnchor(payload.date);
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

interface NewExtraPeriod {
  date: string;
  startTime: string;
  endTime: string;
  classId: string;
  subjectId: string;
  periodLabel: string;
  room: string | null;
}

/**
 * One period, one date, no weekly rule.
 *
 * Mounted on a date rather than on a boolean, like HolidayDialog: the date the
 * teacher clicked IS the dialog's identity, so opening it on another day
 * discards the half-typed draft rather than carrying it across.
 *
 * The date stays editable. It is the one field that is wrong often enough to
 * matter — a make-up class agreed for Friday, clicked on Thursday — and
 * closing and reopening the dialog to fix it would throw the rest away.
 */
function AddExtraPeriodDialog({
  date,
  busy,
  error,
  timezone,
  classes,
  subjects,
  onClose,
  onSubmit,
}: {
  readonly date: string | null;
  readonly busy: boolean;
  readonly error: string | null;
  readonly timezone: string;
  readonly classes: readonly { id: string; label: string }[];
  readonly subjects: readonly { id: string; name: string }[];
  readonly onClose: () => void;
  readonly onSubmit: (payload: NewExtraPeriod) => void | Promise<void>;
}): ReactNode {
  const [when, setWhen] = useState(date ?? '');
  const [startTime, setStartTime] = useState('15:30');
  const [endTime, setEndTime] = useState('16:10');
  const [classId, setClassId] = useState('');
  const [subjectId, setSubjectId] = useState('');
  const [periodLabel, setPeriodLabel] = useState('');
  const [room, setRoom] = useState('');

  if (!date) return null;

  // Both come from the catalogue and neither can be typed, exactly as for a
  // recurring period — so say so rather than show a form that cannot submit.
  const missingCatalog = classes.length === 0 || subjects.length === 0;
  const ready = Boolean(when) && Boolean(classId) && Boolean(subjectId) && startTime < endTime;

  return (
    <Dialog title={`One-off period on ${formatDateLabel(date, timezone)}`} open onClose={onClose}>
      {error ? <Callout tone="danger">{error}</Callout> : null}

      {missingCatalog ? (
        <Callout tone="warning">
          A period needs a class and a subject. <a href="/curriculum">Add those first</a>.
        </Callout>
      ) : null}

      <Callout tone="info">
        This happens once, on one date — a remedial class, a revision session, or a make-up for a
        period that was lost. It does not repeat.
      </Callout>

      <TextField label="Date" type="date" value={when} onChange={setWhen} />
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
        label="What to call it (optional)"
        value={periodLabel}
        onChange={setPeriodLabel}
        hint="Shown on the day, for example “Remedial” or “Revision”."
      />
      <TextField label="Room (optional)" value={room} onChange={setRoom} />

      <div className="row-wrap">
        <Button
          variant="primary"
          loading={busy}
          disabled={!ready || missingCatalog}
          onClick={() =>
            void onSubmit({
              date: when,
              startTime,
              endTime,
              classId,
              subjectId,
              periodLabel,
              room: room.trim() || null,
            })
          }
        >
          Add this period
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

