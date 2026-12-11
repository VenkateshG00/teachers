import { useCallback, useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import { api, ApiClientError } from '../lib/api.js';
import { useAppState } from '../lib/app-state.js';
import { isDownloaded } from '../lib/offline.js';
import { assistantPathForPeriod } from '../lib/period-links.js';
import { Link } from '../lib/router.js';
import { Badge, Callout, Card, ErrorState, SkeletonLines } from '../components/ui.js';
import { formatTimeLabel, formatDateLabel, relativeMinutes } from '../../shared/time.js';
import { findCurrentPeriod, minutesUntil, resolvePeriodPhase } from '../../shared/day.js';
import type { TeachingDay, ResolvedPeriod, PeriodPhase } from '../../shared/day.js';

interface TodayResponse {
  date: string;
  timezone: string;
  day: TeachingDay | null;
  tomorrow: TeachingDay | null;
  quote: { id: string; text_en: string; text_te: string; attribution: string } | null;
  dueTasks: { id: string; title: string; due_date: string | null }[];
  toPrepare: string[];
}

interface RecentDraft {
  id: string;
  title: string;
}

function plannerPath(period: ResolvedPeriod): string {
  return `/planner?date=${period.date}&period=${encodeURIComponent(period.key)}`;
}

export function TodayScreen(): ReactNode {
  const { online, language, me } = useAppState();
  const [data, setData] = useState<TodayResponse | null>(null);
  const [subjects, setSubjects] = useState<Record<string, string>>({});
  const [recentDrafts, setRecentDrafts] = useState<RecentDraft[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [, setTick] = useState(0);

  const load = useCallback(async (): Promise<void> => {
    setLoading(true);
    setError(null);
    try {
      const [today, subjectList] = await Promise.all([
        api.get<TodayResponse>('/api/today'),
        api.get<{ subjects: { id: string; name: string }[] }>('/api/subjects'),
      ]);
      setData(today);
      setSubjects(
        Object.fromEntries(subjectList.subjects.map((subject) => [subject.id, subject.name])),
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
    if (!data) return;
    const controller = new AbortController();
    // The timetable should render even when the lesson library is slow or unavailable.
    void api
      .get<{ lessons: RecentDraft[] }>('/api/lessons?scope=mine&status=draft&limit=2', {
        signal: controller.signal,
      })
      .then(({ lessons }) => {
        if (!controller.signal.aborted) setRecentDrafts(lessons);
      })
      .catch(() => {
        if (!controller.signal.aborted) setRecentDrafts([]);
      });
    return () => controller.abort();
  }, [data]);

  useEffect(() => {
    const timer = setInterval(() => setTick((tick) => tick + 1), 60_000);
    return () => clearInterval(timer);
  }, []);

  const now = new Date();
  const day = data?.day;
  const tomorrow = data?.tomorrow;
  // Use the clock on each tick so the lead card advances with the timetable.
  const current = day ? findCurrentPeriod(day, now) : null;
  const recentDraft = recentDrafts.find((draft) => draft.id !== current?.period.plan?.lessonId);
  const toPrepare =
    data && tomorrow
      ? tomorrow.periods.filter((period) => data.toPrepare.includes(period.key))
      : [];
  /*
   * Tomorrow's prepared lessons that are NOT on this phone.
   *
   * `PeriodPlan.offlineReady` was designed for this and never connected: the
   * server sets it to `false` with a comment saying "the client overlays it
   * from IndexedDB", and no client ever did, so the field has always been false
   * and nothing read it. The feature it was for was therefore opt-in-if-you-
   * remember -- a teacher had to think, the evening before, to open each lesson
   * and press "Save for offline". The ones who forgot found out in a classroom
   * with no signal.
   *
   * This is deliberately a NOTICE and not a bulk download. Building each offline
   * bundle takes three or four requests (presentation, linked quiz, its
   * presentation, its answers), and firing a dozen of those from the Today
   * screen on a slow connection is not a kindness. Telling the teacher which
   * lessons are missing, with a link to each, is the honest half -- and it costs
   * nothing but an IndexedDB read per lesson.
   */
  const tomorrowReady = useMemo(
    () =>
      tomorrow ? tomorrow.periods.filter((period) => period.plan?.status === 'approved') : [],
    [tomorrow],
  );
  const [savedLessonIds, setSavedLessonIds] = useState<ReadonlySet<string>>(new Set());

  useEffect(() => {
    const userId = me?.user.id;
    if (!userId || tomorrowReady.length === 0) return;
    let cancelled = false;
    void (async () => {
      const found = new Set<string>();
      for (const period of tomorrowReady) {
        const lessonId = period.plan!.lessonId;
        try {
          if (await isDownloaded(userId, lessonId)) found.add(lessonId);
        } catch {
          /* A device without IndexedDB simply shows nothing, as before. */
        }
      }
      if (!cancelled) setSavedLessonIds(found);
    })();
    return () => {
      cancelled = true;
    };
    /*
     * `tomorrowReady` is memoised on `tomorrow`, which only changes when the
     * day's data reloads -- NOT on the minute tick that advances the lead card.
     * Without the memo this ran an IndexedDB sweep every sixty seconds.
     */
  }, [me?.user.id, tomorrowReady]);

  const notSavedForTomorrow = tomorrowReady.filter(
    (period) => !savedLessonIds.has(period.plan!.lessonId),
  );

  const firstTomorrow = tomorrow?.periods[0];
  const periodCount = day?.periods.length ?? 0;
  const subjectName = (period: ResolvedPeriod): string => subjects[period.subjectId] ?? 'Lesson';

  return (
    <div className="today-dashboard">
      <header className="today-heading">
        <div>
          <h1>Today</h1>
          {data ? (
            <div className="today-overview">
              <time dateTime={data.date}>{formatDateLabel(data.date, data.timezone)}</time>
              {periodCount ? (
                <span className="today-period-count">
                  {periodCount} {periodCount === 1 ? 'period' : 'periods'}
                </span>
              ) : null}
            </div>
          ) : null}
        </div>
        {data ? (
          <button
            type="button"
            className="btn btn-secondary today-refresh"
            aria-disabled={loading}
            onClick={() => {
              if (!loading) void load();
            }}
          >
            <span aria-hidden="true">↻</span>
            {loading ? 'Refreshing…' : 'Refresh'}
          </button>
        ) : null}
      </header>

      {loading && !data ? (
        <Card>
          <SkeletonLines count={3} />
        </Card>
      ) : null}

      {error && !data ? (
        <div className="stack">
          <ErrorState message={error} onRetry={() => void load()} />
          {!online ? (
            <Link to="/downloads" className="btn btn-primary today-inline-action">
              Open downloaded lessons
            </Link>
          ) : null}
        </div>
      ) : null}

      {data ? (
        <>
          {error ? (
            <Callout tone="warning">
              Could not refresh. {error} Showing the last loaded timetable.
            </Callout>
          ) : null}
          {current ? (
            <NextPeriodCard
              period={current.period}
              phase={current.phase}
              timezone={data.timezone}
              now={now}
              subjectName={subjectName(current.period)}
            />
          ) : (
            <section className="today-lead today-status" aria-labelledby="today-status-title">
              <div>
                <h2 id="today-status-title">
                  {day?.periods.length ? 'Teaching day complete' : 'No periods scheduled today'}
                </h2>
                {day && !day.isTeachingDay && day.calendarDay ? (
                  <p>{day.calendarDay.label}</p>
                ) : null}
                <p className="text-muted">
                  {firstTomorrow
                    ? `Tomorrow’s first period starts at ${formatTimeLabel(firstTomorrow.startTime)}.`
                    : 'No periods scheduled tomorrow.'}
                </p>
              </div>
              <Link to="/planner" className="btn btn-primary">
                {day?.periods.length || day?.calendarDay
                  ? 'Open Planner'
                  : 'Set up your timetable'}
              </Link>
            </section>
          )}

          <div className="today-grid">
            {data.dueTasks.length > 0 ? (
              <Card
                title="Due now"
                className="today-due"
                action={
                  <Link to="/tasks" className="btn btn-ghost">
                    All tasks
                  </Link>
                }
              >
                <ul className="today-task-list">
                  {data.dueTasks.slice(0, 5).map((task) => (
                    <li key={task.id}>
                      {task.title}
                      {task.due_date ? (
                        <time
                          className="text-sm text-muted today-row-detail"
                          dateTime={task.due_date}
                        >
                          {formatDateLabel(task.due_date, data.timezone)}
                        </time>
                      ) : null}
                    </li>
                  ))}
                </ul>
              </Card>
            ) : null}

            {day && (day.periods.length > 0 || day.cancelled.length > 0) ? (
              <Card
                title="Today’s timetable"
                className="today-timetable"
                action={
                  <Link to={`/planner?date=${data.date}`} className="btn btn-ghost">
                    View week
                  </Link>
                }
              >
                <div className="period-list today-period-list">
                  {day.periods.map((period) => (
                    <PeriodRow
                      key={period.key}
                      period={period}
                      phase={resolvePeriodPhase(period, now, data.timezone)}
                      featured={period.key === current?.period.key}
                      subjectName={subjectName(period)}
                    />
                  ))}
                </div>
                {day.cancelled.length > 0 ? (
                  <div className="today-cancelled">
                    <h3>Changed or cancelled</h3>
                    <div className="period-list">
                      {day.cancelled.map((period) => (
                        <div key={period.key} className="period-row today-cancelled-row">
                          <time className="period-time" dateTime={period.startTime}>
                            {formatTimeLabel(period.startTime)}
                          </time>
                          <span>
                            <del className="period-row-title">{subjectName(period)}</del>
                            {period.changed?.note ? (
                              <span className="text-sm text-muted today-row-detail">
                                {period.changed.note}
                              </span>
                            ) : null}
                          </span>
                          <Badge tone="neutral">{period.changed?.kind ?? 'Changed'}</Badge>
                        </div>
                      ))}
                    </div>
                  </div>
                ) : null}
              </Card>
            ) : null}

            {data.quote ? (
              <Card title="Quote for the board" className="today-quote">
                <blockquote>
                  {(language === 'en' || language === 'both') && data.quote.text_en ? (
                    <p lang="en">{data.quote.text_en}</p>
                  ) : null}
                  {(language === 'te' || language === 'both') && data.quote.text_te ? (
                    <p lang="te">{data.quote.text_te}</p>
                  ) : null}
                  {data.quote.attribution ? (
                    <footer className="text-sm text-muted">— {data.quote.attribution}</footer>
                  ) : null}
                </blockquote>
              </Card>
            ) : null}
          </div>

          <div className="today-planning">
            <Card title="Plan & resume" className="today-shortcuts">
              <div className="today-shortcut-list">
                {recentDraft ? (
                  <Link
                    to={`/lessons/${recentDraft.id}`}
                    className="today-shortcut today-shortcut-resume"
                  >
                    <span className="today-shortcut-icon" aria-hidden="true">
                      ✎
                    </span>
                    <span>
                      Resume draft
                      <span className="today-row-detail text-sm text-muted">
                        {recentDraft.title}
                      </span>
                    </span>
                    <span className="today-arrow" aria-hidden="true">
                      →
                    </span>
                  </Link>
                ) : null}
                <Link to="/assistant" className="today-shortcut">
                  <span className="today-shortcut-icon" aria-hidden="true">
                    +
                  </span>
                  Draft a lesson
                  <span className="today-arrow" aria-hidden="true">
                    →
                  </span>
                </Link>
                <Link to="/lessons" className="today-shortcut">
                  <span className="today-shortcut-icon today-shortcut-library" aria-hidden="true">
                    ▤
                  </span>
                  My lessons
                  <span className="today-arrow" aria-hidden="true">
                    →
                  </span>
                </Link>
              </div>
            </Card>

            {toPrepare.length > 0 || notSavedForTomorrow.length > 0 ? (
              <div className="today-work">
                {/*
                  Quiet, and only when there is something to say. A teacher who
                  saves her lessons sees nothing here; one who has not sees
                  exactly which lessons would not open in a classroom with no
                  signal, and a link to each.
                */}
                {notSavedForTomorrow.length > 0 ? (
                  <Card title="Not saved on this phone">
                    <p className="text-sm text-muted">
                      {notSavedForTomorrow.length === 1
                        ? 'One of tomorrow\u2019s lessons is not on this device, so it will not open without a signal.'
                        : `${notSavedForTomorrow.length} of tomorrow\u2019s lessons are not on this device, so they will not open without a signal.`}
                    </p>
                    <div className="period-list">
                      {notSavedForTomorrow.map((period) => (
                        <Link
                          key={period.key}
                          className="period-row today-prep-row"
                          to={`/lessons/${period.plan!.lessonId}`}
                        >
                          <time className="period-time" dateTime={period.startTime}>
                            {formatTimeLabel(period.startTime)}
                          </time>
                          <span>
                            <span className="period-row-title">{period.plan!.lessonTitle}</span>
                            <span className="today-row-detail">
                              Open it and choose Save for offline <span aria-hidden="true">→</span>
                            </span>
                          </span>
                        </Link>
                      ))}
                    </div>
                  </Card>
                ) : null}

                {toPrepare.length > 0 ? (
                  <Card title="To prepare for tomorrow" className="today-tomorrow">
                    <div className="period-list">
                      {toPrepare.map((period) => (
                        <Link
                          key={period.key}
                          className="period-row today-prep-row"
                          to={assistantPathForPeriod(period)}
                        >
                          <time className="period-time" dateTime={period.startTime}>
                            {formatTimeLabel(period.startTime)}
                          </time>
                          <span>
                            <span className="period-row-title">{subjectName(period)}</span>
                            <span className="today-row-detail">
                              Draft a lesson <span aria-hidden="true">→</span>
                            </span>
                          </span>
                        </Link>
                      ))}
                    </div>
                  </Card>
                ) : null}
              </div>
            ) : null}
          </div>
        </>
      ) : null}
    </div>
  );
}

function LessonStatus({ plan }: { plan: ResolvedPeriod['plan'] }): ReactNode {
  if (!plan) return <Badge tone="neutral">No lesson</Badge>;
  if (plan.status === 'approved') return <Badge tone="success">Ready</Badge>;
  if (plan.status === 'archived') return <Badge tone="neutral">Archived</Badge>;
  return <Badge tone="warning">Draft</Badge>;
}

function NextPeriodCard({
  period,
  phase,
  timezone,
  now,
  subjectName,
}: {
  period: ResolvedPeriod;
  phase: PeriodPhase;
  timezone: string;
  now: Date;
  subjectName: string;
}): ReactNode {
  const { plan } = period;
  const inProgress = phase === 'in_progress';
  const label = inProgress
    ? 'In progress'
    : phase === 'starting_soon'
      ? 'Starting soon'
      : 'Next period';
  const lessonPath = plan ? `/lessons/${plan.lessonId}` : null;

  return (
    <section className="today-lead today-lead-period" aria-labelledby="today-period-title">
      <div className="today-period-details">
        <div className="today-period-header">
          <div className="today-period-context">
            <div className="today-phase">
              <span className="today-phase-label">{label}</span>
              {!inProgress ? (
                <span>{relativeMinutes(minutesUntil(period, now, timezone))}</span>
              ) : null}
            </div>
            <h2 id="today-period-title">{subjectName}</h2>
            {period.periodLabel || period.room ? (
              <p className="today-period-meta">
                {[period.periodLabel, period.room].filter(Boolean).join(' · ')}
              </p>
            ) : null}
          </div>
          <dl className="today-period-clock">
            <div>
              <dt>{inProgress ? 'Started' : 'Starts'}</dt>
              <dd>
                <time dateTime={period.startTime}>{formatTimeLabel(period.startTime)}</time>
              </dd>
            </div>
            <div>
              <dt>Ends</dt>
              <dd>
                <time dateTime={period.endTime}>{formatTimeLabel(period.endTime)}</time>
              </dd>
            </div>
          </dl>
        </div>
        {period.changed ? (
          <p className="today-period-meta">
            {period.changed.kind === 'moved'
              ? `Moved from ${formatDateLabel(period.changed.originalDate, timezone)}`
              : 'Period changed'}
            {period.changed.note ? ` — ${period.changed.note}` : ''}
          </p>
        ) : null}
        <div className="today-lesson">
          <LessonStatus plan={plan} />
          {plan ? <span>{plan.lessonTitle}</span> : null}
        </div>
      </div>
      <div className="today-actions">
        {/* The presentation endpoint only serves approved lessons. */}
        {plan?.status === 'approved' && lessonPath ? (
          <>
            <Link to={`/class/${plan.lessonId}`} className="btn btn-primary">
              Open Class Mode
              <span aria-hidden="true">→</span>
            </Link>
            <Link to={lessonPath} className="btn btn-ghost">
              Edit lesson
            </Link>
          </>
        ) : lessonPath ? (
          <Link to={lessonPath} className="btn btn-primary">
            {plan?.status === 'archived' ? 'Open lesson' : 'Review draft'}
          </Link>
        ) : (
          <Link to={plannerPath(period)} className="btn btn-primary">
            Plan this lesson
          </Link>
        )}
      </div>
    </section>
  );
}

function PeriodRow({
  period,
  phase,
  featured,
  subjectName,
}: {
  period: ResolvedPeriod;
  phase: PeriodPhase;
  featured: boolean;
  subjectName: string;
}): ReactNode {
  const inProgress = phase === 'in_progress';
  return (
    <Link
      to={period.plan ? `/lessons/${period.plan.lessonId}` : plannerPath(period)}
      className={`period-row${featured ? ' today-row-featured' : ''}`}
    >
      <span className="period-time">
        <time dateTime={period.startTime}>{formatTimeLabel(period.startTime)}</time>
        <span className="today-row-detail">
          <span className="sr-only"> to </span>
          <time dateTime={period.endTime}>{formatTimeLabel(period.endTime)}</time>
        </span>
      </span>
      <span>
        <span className="period-row-title">{subjectName}</span>
        <span className="text-sm text-muted today-row-detail">
          {inProgress ? 'In progress · ' : ''}
          {period.periodLabel || 'Period'}
          {period.room ? ` · ${period.room}` : ''}
        </span>
      </span>
      <LessonStatus plan={period.plan} />
    </Link>
  );
}
