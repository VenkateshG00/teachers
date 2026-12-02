/**
 * Today.
 *
 * The shape follows Chalkwright's lesson: one canonical day, a clearly separated
 * "what is happening now", and one tap from there into the classroom view.
 * Everything else on the screen is secondary to the next period.
 */

import { useCallback, useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { api, ApiClientError } from '../lib/api.js';
import { useAppState } from '../lib/app-state.js';
import { Link, useNavigate } from '../lib/router.js';
import { Badge, Button, Callout, Card, EmptyState, ErrorState, SkeletonLines } from '../components/ui.js';
import { formatTimeLabel, formatDateLabel, relativeMinutes } from '../../shared/time.js';
import { minutesUntil, resolvePeriodPhase } from '../../shared/day.js';
import type { TeachingDay, ResolvedPeriod, PeriodPhase } from '../../shared/day.js';

interface TodayResponse {
  date: string;
  timezone: string;
  day: TeachingDay | null;
  tomorrow: TeachingDay | null;
  current: { periodKey: string; phase: PeriodPhase } | null;
  quote: { id: string; text_en: string; text_te: string; attribution: string } | null;
  dueTasks: {
    id: string;
    title: string;
    category: string;
    due_date: string | null;
    completed: boolean;
  }[];
  toPrepare: string[];
}

interface SubjectLookup {
  [id: string]: { name: string; colour: string };
}

export function TodayScreen(): ReactNode {
  const { online, language } = useAppState();
  const navigate = useNavigate();
  const [data, setData] = useState<TodayResponse | null>(null);
  const [subjects, setSubjects] = useState<SubjectLookup>({});
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  // Re-renders on a timer so "in 25 min" stays true without a reload.
  const [, setTick] = useState(0);

  const load = useCallback(async (): Promise<void> => {
    setLoading(true);
    setError(null);
    try {
      const [today, subjectList] = await Promise.all([
        api.get<TodayResponse>('/api/today'),
        api.get<{ subjects: { id: string; name: string; colour: string }[] }>('/api/subjects'),
      ]);
      setData(today);
      setSubjects(
        Object.fromEntries(subjectList.subjects.map((s) => [s.id, { name: s.name, colour: s.colour }])),
      );
    } catch (caught) {
      if (caught instanceof ApiClientError && caught.code === 'offline') {
        setError('You are offline. Open Downloads to see lessons saved on this device.');
      } else {
        setError(caught instanceof Error ? caught.message : 'Could not load today.');
      }
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    const timer = setInterval(() => setTick((t) => t + 1), 60_000);
    return () => clearInterval(timer);
  }, []);

  if (loading && !data) {
    return (
      <div className="stack">
        <h1>Today</h1>
        <Card>
          <SkeletonLines count={3} />
        </Card>
      </div>
    );
  }

  if (error && !data) {
    return (
      <div className="stack">
        <h1>Today</h1>
        <ErrorState message={error} onRetry={() => void load()} />
        {!online ? (
          <Link to="/downloads" className="btn btn-primary" style={{ alignSelf: 'flex-start' }}>
            Open downloaded lessons
          </Link>
        ) : null}
      </div>
    );
  }

  if (!data) return null;

  const { day, tomorrow, timezone } = data;
  const now = new Date();
  const currentPeriod = data.current
    ? (day?.periods.find((p) => p.key === data.current!.periodKey) ?? null)
    : null;

  return (
    <div className="stack">
      <div className="row-between">
        <div>
          <h1>Today</h1>
          <p className="text-muted">{formatDateLabel(data.date, timezone)}</p>
        </div>
        <Button variant="ghost" size="sm" onClick={() => void load()}>
          Refresh
        </Button>
      </div>

      {day && !day.isTeachingDay && day.calendarDay ? (
        <Callout tone="info">
          <strong>{day.calendarDay.label}</strong> — no classes are scheduled today.
        </Callout>
      ) : null}

      {/* --- the next period, the one thing this screen is for --- */}
      {currentPeriod ? (
        <NextPeriodCard
          period={currentPeriod}
          phase={data.current!.phase}
          timezone={timezone}
          now={now}
          subjectName={subjects[currentPeriod.subjectId]?.name ?? 'Lesson'}
          onOpenClassMode={() => {
            if (currentPeriod.plan) navigate(`/class/${currentPeriod.plan.lessonId}`);
          }}
          onEditLesson={() => {
            // Open the lesson itself. This used to go to the planner, which
            // ignores the period parameter, so the teacher landed on the week
            // grid and had to find the period again — in the half minute
            // before a lesson starts.
            if (currentPeriod.plan) navigate(`/lessons/${currentPeriod.plan.lessonId}`);
          }}
          onPlan={() => navigate(`/planner?date=${currentPeriod.date}&period=${encodeURIComponent(currentPeriod.key)}`)}
        />
      ) : day && day.periods.length > 0 ? (
        <Card>
          <p className="text-muted">
            That is every period for today. {tomorrow && tomorrow.periods.length > 0
              ? `Tomorrow starts at ${formatTimeLabel(tomorrow.periods[0]!.startTime)}.`
              : 'Nothing is scheduled tomorrow.'}
          </p>
        </Card>
      ) : (
        <EmptyState
          title="No periods scheduled today"
          body="Add your timetable and Today will show your next period, its lesson, and the day's tasks."
          action={
            <Link to="/planner" className="btn btn-primary">
              Set up your timetable
            </Link>
          }
        />
      )}

      {/* --- the rest of the day --- */}
      {day && day.periods.length > 0 ? (
        <Card title="Today's timetable">
          <div className="period-list">
            {day.periods.map((period) => {
              const phase = resolvePeriodPhase(period, now, timezone);
              return (
                <PeriodRow
                  key={period.key}
                  period={period}
                  phase={phase}
                  subjectName={subjects[period.subjectId]?.name ?? 'Lesson'}
                  onOpen={() => {
                    if (period.plan) navigate(`/lessons/${period.plan.lessonId}`);
                    else navigate(`/planner?date=${period.date}&period=${encodeURIComponent(period.key)}`);
                  }}
                />
              );
            })}
          </div>
          {day.cancelled.length > 0 ? (
            <div style={{ marginTop: 'var(--space-4)' }}>
              <p className="text-sm text-muted">Changed or cancelled</p>
              <div className="period-list">
                {day.cancelled.map((period) => (
                  <div key={period.key} className="period-row period-row-cancelled">
                    <span className="period-time">{formatTimeLabel(period.startTime)}</span>
                    <span>
                      <span className="period-row-title">
                        {subjects[period.subjectId]?.name ?? 'Lesson'}
                      </span>
                      {period.changed?.note ? (
                        <span className="text-sm text-muted"> — {period.changed.note}</span>
                      ) : null}
                    </span>
                    <Badge tone="neutral">{period.changed?.kind ?? 'changed'}</Badge>
                  </div>
                ))}
              </div>
            </div>
          ) : null}
        </Card>
      ) : null}

      {/* --- lessons to prepare --- */}
      {tomorrow && data.toPrepare.length > 0 ? (
        <Card title="To prepare for tomorrow">
          <p className="text-muted">
            {data.toPrepare.length} {data.toPrepare.length === 1 ? 'period has' : 'periods have'} no
            lesson attached yet.
          </p>
          <div className="period-list" style={{ marginTop: 'var(--space-3)' }}>
            {tomorrow.periods
              .filter((p) => data.toPrepare.includes(p.key))
              .map((period) => (
                <button
                  key={period.key}
                  type="button"
                  className="period-row"
                  onClick={() =>
                    navigate(
                      `/assistant?subject=${period.subjectId}&class=${period.classId}&period=${encodeURIComponent(period.key)}&date=${period.date}`,
                    )
                  }
                >
                  <span className="period-time">{formatTimeLabel(period.startTime)}</span>
                  <span className="period-row-title">
                    {subjects[period.subjectId]?.name ?? 'Lesson'}
                  </span>
                  <Badge tone="primary">Draft a lesson</Badge>
                </button>
              ))}
          </div>
        </Card>
      ) : null}

      {/* --- board quote --- */}
      {data.quote ? (
        <div className="quote-card">
          <p className="text-sm text-muted">Quote for the board</p>
          {(language === 'en' || language === 'both') && data.quote.text_en ? (
            <p className="quote-text" lang="en">
              {data.quote.text_en}
            </p>
          ) : null}
          {(language === 'te' || language === 'both') && data.quote.text_te ? (
            <p className="quote-text" lang="te">
              {data.quote.text_te}
            </p>
          ) : null}
          {data.quote.attribution ? (
            <p className="quote-attribution">— {data.quote.attribution}</p>
          ) : null}
        </div>
      ) : null}

      {/* --- due tasks --- */}
      {data.dueTasks.length > 0 ? (
        <Card
          title="Due now"
          action={
            <Link to="/tasks" className="btn btn-ghost btn-sm">
              All tasks
            </Link>
          }
        >
          <ul>
            {data.dueTasks.slice(0, 5).map((task) => (
              <li key={task.id}>
                {task.title}
                {task.due_date ? <span className="text-sm text-muted"> — {task.due_date}</span> : null}
              </li>
            ))}
          </ul>
        </Card>
      ) : null}
    </div>
  );
}

function NextPeriodCard({
  period,
  phase,
  timezone,
  now,
  subjectName,
  onOpenClassMode,
  onEditLesson,
  onPlan,
}: {
  period: ResolvedPeriod;
  phase: PeriodPhase;
  timezone: string;
  now: Date;
  subjectName: string;
  onOpenClassMode: () => void;
  onEditLesson: () => void;
  onPlan: () => void;
}): ReactNode {
  const delta = minutesUntil(period, now, timezone);
  const label =
    phase === 'in_progress' ? 'Now' : phase === 'starting_soon' ? 'Starting soon' : 'Next period';

  return (
    <section className="next-period">
      <p className="next-period-label">{label}</p>
      <h2 className="next-period-title">{subjectName}</h2>
      <p className="next-period-meta">
        {formatTimeLabel(period.startTime)}–{formatTimeLabel(period.endTime)}
        {period.periodLabel ? ` · ${period.periodLabel}` : ''}
        {period.room ? ` · ${period.room}` : ''}
        {phase !== 'in_progress' ? ` · ${relativeMinutes(delta)}` : ''}
      </p>

      {period.changed ? (
        <p className="next-period-meta" style={{ marginTop: 'var(--space-2)' }}>
          Moved from {period.changed.originalDate}
          {period.changed.note ? ` — ${period.changed.note}` : ''}
        </p>
      ) : null}

      <div className="row" style={{ marginTop: 'var(--space-4)' }}>
        {period.plan ? (
          <>
            {/*
              One tap from Today into the classroom view -- but only once the
              lesson is approved.

              This button used to be offered for a draft, immediately beside a
              badge reading "Draft", and the presentation endpoint served it.
              PRD §3 is explicit: "nothing reaches a class until the teacher
              approves it." The endpoint now refuses a draft, so offering the
              button here would be offering a refusal.
            */}
            {period.plan.status === 'approved' ? (
              <Button variant="primary" size="lg" onClick={onOpenClassMode}>
                Open Class Mode
              </Button>
            ) : (
              <Button variant="primary" size="lg" onClick={onEditLesson}>
                Check it over and approve
              </Button>
            )}
            <Button variant="ghost" onClick={onEditLesson} className="no-print">
              <span style={{ color: 'inherit' }}>Edit lesson</span>
            </Button>
          </>
        ) : (
          <Button variant="primary" size="lg" onClick={onPlan}>
            Plan this lesson
          </Button>
        )}
      </div>
    </section>
  );
}

function PeriodRow({
  period,
  phase,
  subjectName,
  onOpen,
}: {
  period: ResolvedPeriod;
  phase: PeriodPhase;
  subjectName: string;
  onOpen: () => void;
}): ReactNode {
  return (
    <button
      type="button"
      className={`period-row ${phase === 'in_progress' ? 'period-row-now' : ''}`}
      onClick={onOpen}
    >
      <span className="period-time">
        {formatTimeLabel(period.startTime)}
        <br />
        {formatTimeLabel(period.endTime)}
      </span>
      <span>
        <span className="period-row-title">{subjectName}</span>
        <br />
        <span className="text-sm text-muted">
          {period.periodLabel || 'Period'}
          {period.room ? ` · ${period.room}` : ''}
        </span>
      </span>
      {period.plan ? (
        <Badge tone={period.plan.status === 'approved' ? 'success' : 'warning'}>
          {period.plan.status === 'approved' ? 'Ready' : 'Draft'}
        </Badge>
      ) : (
        <Badge tone="neutral">No lesson</Badge>
      )}
    </button>
  );
}
