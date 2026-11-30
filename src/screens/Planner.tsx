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
  Badge, Button, Callout, Card, Dialog, EmptyState, SkeletonLines,
} from '../components/ui.js';
import { addDays, startOfWeek, todayInZone, formatTimeLabel, formatDateLabel, weekDates } from '../../shared/time.js';
import type { TeachingDay } from '../../shared/day.js';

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
      const [schedule, subjectList] = await Promise.all([
        api.get<{ days: TeachingDay[] }>(`/api/schedule?from=${from}&to=${to}`),
        api.get<{ subjects: { id: string; name: string }[] }>('/api/subjects'),
      ]);
      setDays(schedule.days);
      setSubjects(Object.fromEntries(subjectList.subjects.map((s) => [s.id, s.name])));
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Could not load the week.');
    } finally {
      setLoading(false);
    }
  }, [from, to]);

  useEffect(() => {
    void load();
  }, [load]);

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
              <Button variant="primary" onClick={() => setImportOpen(true)}>
                Import a timetable
              </Button>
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
                <Badge tone="neutral">{day.calendarDay.label}</Badge>
              ) : null}

              {day.periods.length === 0 && day.isTeachingDay ? (
                <p className="text-sm text-muted">No periods</p>
              ) : null}

              <div className="stack-sm" style={{ marginTop: 'var(--space-2)' }}>
                {day.periods.map((period) => (
                  <button
                    key={period.key}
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
                ))}
              </div>
            </div>
          ))}
        </div>
      )}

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
