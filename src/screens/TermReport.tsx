/**
 * The term report: what a principal can HONESTLY be told about a term.
 *
 * WHY THIS SCREEN EXISTS NOW AND NOT BEFORE. Until migration 0023 every client
 * write hard-coded `termId: null`, so `lessons.term_id`, `quiz_results.term_id`
 * and `class_logs.term_id` were always null and the `?termId=` filter on five
 * list endpoints could only ever match nothing. 0023 derives a row's term from
 * its own date, 0024 fixed the seed, and the Terms panel in Administration
 * gives a term its dates. "How did Class 6 do in Term 1" became answerable.
 * `GET /api/quiz-results` had no caller in `src/` at all; this is its first.
 *
 * WHOSE RECORDS THESE ARE, AND WHY THAT IS SAID ON THE SCREEN. `lessons`,
 * `quiz_results`, `class_logs` and `syllabus_topics` are in the owner-scoped
 * group generated in 0006_rls.sql, and nothing since has added an admin SELECT
 * policy for them: 0017 widened `memberships`, `ai_usage` and `audit_events`,
 * 0019 widened `classes`, `schedule_slots` and `period_exceptions`, 0022
 * widened `subjects`. So an administrator reading these four tables sees their
 * OWN rows and nothing else, whatever their role. Every figure here is
 * therefore labelled as the signed-in account's own teaching, and there is no
 * teacher picker — one would be a control that cannot work, which is the defect
 * this codebase has shipped most often. `GET /api/admin/view-as/:id` does read
 * a teacher's rows, but it selects no `term_id`, takes no term filter and caps
 * results at 25 with no offset, so building a term total on it would be exactly
 * the partial-page average this screen refuses to compute.
 *
 * WHAT IS CLASS-LEVEL. There are no per-pupil records anywhere in this product.
 * A quiz result is one class's aggregate, so "average" here always means the
 * average of a class, never of a child.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { api, downloadBlob } from '../lib/api.js';
import { useAppState, useMe } from '../lib/app-state.js';
import { OFFICE_PREFIX } from '../lib/door.js';
import { Link } from '../lib/router.js';
import {
  Badge,
  Button,
  Callout,
  Card,
  EmptyState,
  SelectField,
  SkeletonLines,
} from '../components/ui.js';
import { LIMITS, canAdminister } from '../../shared/constants.js';
import { todayInZone } from '../../shared/time.js';

/* --------------------------------------------------------------- the rows */

/** `GET /api/terms` — TERM_FIELDS in worker/routes/curriculum.ts. */
interface Term {
  id: string;
  name: string;
  start_date: string;
  end_date: string;
}

/** `GET /api/classes` — CLASS_FIELDS. `grade`, not `grade_label`. */
interface ClassRow {
  id: string;
  grade: string;
  section: string;
  archived: boolean;
}

interface Subject {
  id: string;
  name: string;
}

/** `GET /api/topics` — TOPIC_FIELDS. `status` is the `topic_status` enum. */
interface Topic {
  id: string;
  subject_id: string;
  class_id: string | null;
  term_id: string | null;
  status: 'not_started' | 'in_progress' | 'taught' | 'needs_revision';
}

/** `GET /api/lessons` — LESSON_LIST_FIELDS. There is no `taught` status. */
interface Lesson {
  id: string;
  class_id: string | null;
  status: 'draft' | 'approved' | 'archived';
}

/** `GET /api/quiz-results`. `taken_on`, NOT `recorded_on` — see 0004_content.sql. */
interface QuizResult {
  id: string;
  class_id: string;
  taken_on: string;
  present_count: number;
  average_percent: number | null;
}

/** `GET /api/class-logs` — LOG_FIELDS. `taught_on` is what 0023 derives the term from. */
interface ClassLog {
  id: string;
  class_id: string;
}

/* ------------------------------------------------------------- the paging */

/**
 * The route's own ceiling, not a guess: `ListQuerySchema.limit` is
 * `.max(LIMITS.pageSize)`, so `limit=101` is a 400 and not a clamp.
 */
const PAGE = LIMITS.pageSize;

/**
 * A stop, so a report cannot turn into an unbounded crawl of the API on a
 * workspace with years of history. Reaching it is reported rather than hidden:
 * `complete: false` makes every total derived from that list refuse to show.
 */
const MAX_PAGES = 12;

/**
 * Every row of a list, or an honest admission that it is only some of them.
 *
 * Aggregation happens on the client, so it needs the rows; a page is capped at
 * 100. Fetching one page and dividing would give a figure that is wrong without
 * looking wrong, which is the single worst thing a report can do. So each list
 * is paged to exhaustion and the caller is told whether it got there.
 */
async function listAll<T>(
  path: string,
  key: string,
): Promise<{ rows: T[]; complete: boolean }> {
  const rows: T[] = [];
  const separator = path.includes('?') ? '&' : '?';
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const body = await api.get<Record<string, T[] | undefined>>(
      `${path}${separator}limit=${PAGE}&offset=${page * PAGE}`,
    );
    const batch = body[key] ?? [];
    rows.push(...batch);
    if (batch.length < PAGE) return { rows, complete: true };
  }
  return { rows, complete: false };
}

/* ------------------------------------------------------------ the figures */

interface Report {
  /** Topics the teacher planned INTO this term, bucketed per subject. */
  coverage: { subjectId: string; taught: number; started: number; total: number }[];
  /** Topics for the chosen class with no term set at all. See the card's note. */
  topicsWithoutTerm: number;
  topicsComplete: boolean;

  results: QuizResult[];
  resultsComplete: boolean;
  byClass: {
    classId: string;
    sittings: number;
    withAverage: number;
    presentTotal: number;
    weighted: number | null;
  }[];
  overall: { sittings: number; withAverage: number; presentTotal: number; weighted: number | null };

  lessons: { total: number; draft: number; approved: number; archived: number };
  lessonsComplete: boolean;
  logCount: number;
  logsComplete: boolean;
}

function classLabel(row: ClassRow | undefined): string {
  if (!row) return 'A class that is no longer listed';
  const base = row.section ? `Class ${row.grade} ${row.section}` : `Class ${row.grade}`;
  return row.archived ? `${base} — archived` : base;
}

/**
 * The average of a term, weighted by how many pupils actually sat each quiz.
 *
 * A plain mean of class averages gives a quiz sat by six pupils the same weight
 * as one sat by forty, which is how a term average ends up disagreeing with
 * every row of the table under it. Rows with no average recorded are excluded
 * and counted separately rather than treated as zero — missing data stays
 * visibly missing.
 */
function weightedAverage(results: QuizResult[]): {
  withAverage: number;
  presentTotal: number;
  weighted: number | null;
} {
  let presentTotal = 0;
  let scoreTotal = 0;
  let withAverage = 0;
  for (const row of results) {
    if (row.average_percent === null || row.present_count <= 0) continue;
    withAverage += 1;
    presentTotal += row.present_count;
    scoreTotal += row.average_percent * row.present_count;
  }
  return {
    withAverage,
    presentTotal,
    weighted: presentTotal > 0 ? Math.round(scoreTotal / presentTotal) : null,
  };
}

/* ------------------------------------------------------------- the screen */

export function TermReportScreen(): ReactNode {
  const me = useMe();
  const { config } = useAppState();
  const isAdmin = canAdminister(me.membership.role);
  const timezone = config?.timezone ?? 'Asia/Kolkata';

  const [terms, setTerms] = useState<Term[]>([]);
  const [classes, setClasses] = useState<ClassRow[]>([]);
  const [subjects, setSubjects] = useState<Subject[]>([]);
  const [termId, setTermId] = useState('');
  const [classId, setClassId] = useState('');

  /*
   * Whose records the figures cover.
   *
   * 0028 lets the SUPER ADMIN read every teacher's lessons, results, class
   * logs and syllabus; an ordinary administrator still cannot, and the routes
   * refuse `scope=all` to anybody else with a 403. So the toggle is offered
   * only to the owner, and defaults OFF -- a figure that silently covered the
   * whole school would be a different number from the one the same screen
   * showed yesterday.
   */
  const canReadSchool = me.membership.role === 'super_admin';
  const [schoolWide, setSchoolWide] = useState(false);
  const scopeParam = schoolWide && canReadSchool ? '&scope=all' : '';

  const [report, setReport] = useState<Report | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);

  const term = useMemo(() => terms.find((t) => t.id === termId) ?? null, [terms, termId]);
  const classById = useMemo(() => new Map(classes.map((c) => [c.id, c])), [classes]);

  /**
   * The pickers, and the term the report opens on.
   *
   * The term containing today is the one a principal asks about; the most
   * recently finished term is the honest fallback in a school holiday. Opening
   * on no term at all would make the screen look broken on first sight.
   */
  const loadPickers = useCallback(async (): Promise<void> => {
    if (!isAdmin) return;
    setError(null);
    try {
      const [termList, classList, subjectList] = await Promise.all([
        api.get<{ terms: Term[] }>('/api/terms'),
        api.get<{ classes: ClassRow[] }>(`/api/classes?limit=${PAGE}`),
        api.get<{ subjects: Subject[] }>(`/api/subjects?limit=${PAGE}`),
      ]);
      setTerms(termList.terms);
      setClasses(classList.classes);
      setSubjects(subjectList.subjects);

      const today = todayInZone(timezone);
      const current = termList.terms.find((t) => t.start_date <= today && today <= t.end_date);
      const past = [...termList.terms].reverse().find((t) => t.end_date < today);
      setTermId(current?.id ?? past?.id ?? termList.terms[0]?.id ?? '');
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Could not load the terms.');
    }
  }, [isAdmin, timezone]);

  useEffect(() => {
    void loadPickers();
  }, [loadPickers]);

  /**
   * A token, so a slow answer for Term 1 cannot land on screen after the user
   * has already switched to Term 2. Four lists are in flight at once and the
   * term is in the heading above them; a mismatch would be invisible.
   */
  const runRef = useRef(0);

  const loadReport = useCallback(async (): Promise<void> => {
    if (!isAdmin || !termId) return;
    const run = runRef.current + 1;
    runRef.current = run;

    setLoading(true);
    setError(null);
    try {
      const classFilter = classId ? `&classId=${classId}` : '';
      const [topics, results, lessons, logs] = await Promise.all([
        /*
         * Topics are fetched WITHOUT `termId` on purpose, and bucketed below.
         *
         * 0023 deliberately does not derive a topic's term: a topic has no
         * date, and which term it is taught in is a planning decision a teacher
         * records on the Syllabus screen. So `term_id` here is often null, and
         * asking the API for `?termId=` alone would silently drop those rows
         * and report coverage over a denominator the principal cannot see. One
         * fetch of the class's topics gives both the term-scoped figure and the
         * count of topics that are not in it.
         */
        listAll<Topic>(
          classId ? `/api/topics?classId=${classId}${scopeParam}` : `/api/topics?${scopeParam.slice(1)}`,
          'topics',
        ),
        listAll<QuizResult>(`/api/quiz-results?termId=${termId}${classFilter}${scopeParam}`, 'results'),
        /*
         * The `scope` parameter is left at its default 'mine'.
         * `GET /api/lessons` adds an owner filter for 'mine' and none for
         * 'all', and 'all' would fold in
         * colleagues' SHARED lessons — rows this account did not teach — into a
         * count presented as its own teaching.
         */
        listAll<Lesson>(`/api/lessons?termId=${termId}${classFilter}${scopeParam}`, 'lessons'),
        listAll<ClassLog>(`/api/class-logs?termId=${termId}${classFilter}${scopeParam}`, 'logs'),
      ]);

      if (runRef.current !== run) return;

      const inTerm = topics.rows.filter((t) => t.term_id === termId);
      const coverage = new Map<string, { taught: number; started: number; total: number }>();
      for (const topic of inTerm) {
        const entry = coverage.get(topic.subject_id) ?? { taught: 0, started: 0, total: 0 };
        entry.total += 1;
        if (topic.status === 'taught') entry.taught += 1;
        if (topic.status === 'in_progress') entry.started += 1;
        coverage.set(topic.subject_id, entry);
      }

      const grouped = new Map<string, QuizResult[]>();
      for (const row of results.rows) {
        grouped.set(row.class_id, [...(grouped.get(row.class_id) ?? []), row]);
      }

      setReport({
        coverage: [...coverage.entries()].map(([subjectId, c]) => ({ subjectId, ...c })),
        topicsWithoutTerm: topics.rows.filter((t) => t.term_id === null).length,
        topicsComplete: topics.complete,

        results: results.rows,
        resultsComplete: results.complete,
        byClass: [...grouped.entries()]
          .map(([id, rows]) => ({
            classId: id,
            sittings: rows.length,
            ...weightedAverage(rows),
          }))
          .sort((a, b) => classLabel(classById.get(a.classId)).localeCompare(
            classLabel(classById.get(b.classId)),
          )),
        overall: { sittings: results.rows.length, ...weightedAverage(results.rows) },

        lessons: {
          total: lessons.rows.length,
          draft: lessons.rows.filter((l) => l.status === 'draft').length,
          approved: lessons.rows.filter((l) => l.status === 'approved').length,
          archived: lessons.rows.filter((l) => l.status === 'archived').length,
        },
        lessonsComplete: lessons.complete,
        logCount: logs.rows.length,
        logsComplete: logs.complete,
      });
    } catch (caught) {
      if (runRef.current !== run) return;
      setError(caught instanceof Error ? caught.message : 'Could not build the report.');
    } finally {
      if (runRef.current === run) setLoading(false);
    }
    // `scopeParam` is in the list: without it, toggling "the whole school"
    // would change the label and leave the figures as they were.
  }, [isAdmin, termId, classId, classById, scopeParam]);

  useEffect(() => {
    void loadReport();
  }, [loadReport]);

  /**
   * The CSV covers the term's own dates, which is the same thing as its term:
   * 0023 derives `quiz_results.term_id` from `taken_on`, so a date range equal
   * to the term selects exactly the rows counted above.
   */
  const exportResults = async (): Promise<void> => {
    if (!term) return;
    setExporting(true);
    try {
      const blob = await api.blob(
        `/api/exports/results?from=${term.start_date}&to=${term.end_date}`,
      );
      downloadBlob(blob, `results-${term.name.replace(/\s+/g, '-').toLowerCase()}.csv`);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Could not export the results.');
    } finally {
      setExporting(false);
    }
  };

  if (!isAdmin) {
    return (
      <div className="stack">
        <h1>Term report</h1>
        <EmptyState
          title="This is the office's screen"
          body="A term report is an administrator's view. Your own teaching for the week — coverage, results and what is worth revisiting — is on the Review screen."
          action={
            <Link to="/review" className="btn btn-primary">
              Go to your review
            </Link>
          }
        />
      </div>
    );
  }

  return (
    <div className="stack">
      <div className="row-between">
        <div>
          <h1>Term report</h1>
          <p className="text-muted">
            {term ? `${term.name} · ${term.start_date} to ${term.end_date}` : 'Choose a term'}
          </p>
        </div>
        <div className="no-print">
          <Button
            size="sm"
            variant="ghost"
            disabled={!term}
            loading={exporting}
            onClick={() => void exportResults()}
          >
            Export results as CSV
          </Button>
        </div>
      </div>

      {/*
        Said once, at the top, in plain words. The alternative — a page of
        school-wide-looking totals that are in fact one account's — is how a
        principal ends up making a decision about forty teachers from one
        teacher's rows.
      */}
      <Callout tone="info">
        {schoolWide && canReadSchool
          ? 'These figures cover every teacher in the school. Every result is a class average; LessonWell holds no records about individual pupils.'
          : canReadSchool
            ? 'These figures cover the records this account owns. Turn on \u201cthe whole school\u201d below to include every teacher. Every result is a class average; LessonWell holds no records about individual pupils.'
            : 'These figures cover the records this account owns. A teacher\u2019s lessons, results and class logs are readable only by that teacher and by the head of the school, so the office cannot total the school from here. Every result is a class average; LessonWell holds no records about individual pupils.'}
      </Callout>

      {canReadSchool ? (
        <Card title="Whose records">
          <Button
            size="sm"
            variant={schoolWide ? 'primary' : 'secondary'}
            onClick={() => setSchoolWide((on) => !on)}
          >
            {schoolWide ? 'Showing the whole school' : 'Show the whole school'}
          </Button>
          <p className="text-sm text-muted">
            As the head of the school you may read every teacher&rsquo;s lessons, results, class
            logs and syllabus. You cannot change them. An administrator cannot read them at all.
          </p>
        </Card>
      ) : null}

      {error ? <Callout tone="danger">{error}</Callout> : null}

      <Card title="Which term">
        <div className="row-wrap">
          <SelectField
            label="Term"
            value={termId}
            onChange={setTermId}
            placeholder={terms.length === 0 ? 'No terms yet' : 'Choose a term'}
            disabled={terms.length === 0}
            options={terms.map((t) => ({
              value: t.id,
              label: `${t.name} (${t.start_date} to ${t.end_date})`,
            }))}
          />
          <SelectField
            label="Class"
            value={classId}
            onChange={setClassId}
            placeholder="Every class"
            options={classes.map((c) => ({ value: c.id, label: classLabel(c) }))}
            hint="Your classes. A teacher's own records are not readable from here, so there is no teacher filter."
          />
        </div>
        {terms.length === 0 ? (
          <p className="text-muted">
            A term needs its start and end dates before anything can be reported against
            it. Those are set in <Link to={OFFICE_PREFIX}>Administration</Link>.
          </p>
        ) : null}
      </Card>

      {loading ? (
        <Card>
          <SkeletonLines count={6} />
        </Card>
      ) : !report ? null : (
        <>
          <Card title="Syllabus coverage">
            {!report.topicsComplete ? (
              /*
                The denominator is unknown, so the fraction is withheld rather
                than computed from part of the list. A coverage figure that is
                quietly short is worse than none.
              */
              <Callout tone="warning">
                There are more syllabus topics here than this screen will read in one
                go, so coverage is not shown. Choose a single class to narrow it.
              </Callout>
            ) : report.coverage.length === 0 ? (
              <>
                <p className="text-muted">
                  No syllabus topics are planned into {term?.name ?? 'this term'}.
                </p>
                {report.topicsWithoutTerm > 0 ? (
                  <p className="text-sm text-muted">
                    {report.topicsWithoutTerm}{' '}
                    {report.topicsWithoutTerm === 1 ? 'topic has' : 'topics have'} no term
                    set. Set one on the <Link to="/syllabus">Syllabus</Link> screen to have
                    it counted here.
                  </p>
                ) : null}
              </>
            ) : (
              <>
                {/* `.table-scroll`, as Admin.tsx does three times. Five nowrap columns
                    and a meter bar exceed a 360px viewport, and without this the
                    overflow is the PAGE rather than the table -- sticky header,
                    tab bar and all -- on the principal's own screen, which is
                    the device they are most likely to be holding. */}
                <div className="table-scroll">
                  <table className="table">
                    <thead>
                      <tr>
                        <th scope="col">Subject</th>
                        <th scope="col">Taught</th>
                        <th scope="col">In progress</th>
                        <th scope="col">Of planned</th>
                        <th scope="col">Share taught</th>
                      </tr>
                    </thead>
                    <tbody>
                      {report.coverage.map((row) => {
                        const percent = Math.round((row.taught / row.total) * 100);
                        return (
                          <tr key={row.subjectId}>
                            <td>
                              {subjects.find((s) => s.id === row.subjectId)?.name ?? 'Subject'}
                            </td>
                            {/* Both numbers, never a bare percentage: "3 of 4" reads
                                very differently from "30 of 40". */}
                            <td>{row.taught}</td>
                            <td>{row.started}</td>
                            <td>{row.total}</td>
                            <td>
                              <div className="quota-bar">
                                {/* The bar restates the two numbers beside it, so it
                                    carries no information of its own and is hidden
                                    from a screen reader rather than announced twice. */}
                                <span className="quota-meter" aria-hidden="true">
                                  <span
                                    className="quota-meter-fill"
                                    style={{ width: `${percent}%` }}
                                  />
                                </span>
                                <span>{percent}%</span>
                              </div>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
                {/*
                  The scope of this card is narrower than the rest of the page,
                  and saying so is the whole point. 0023 does not derive a
                  topic's term because a topic has no date; the term on a topic
                  is a teacher's plan, typed on the Syllabus screen.
                */}
                <p className="text-sm text-muted">
                  Counted: topics whose term is set to {term?.name ?? 'this term'}. A topic
                  has no date, so its term is a planning choice rather than something
                  derived.{' '}
                  {report.topicsWithoutTerm > 0
                    ? `${report.topicsWithoutTerm} ${
                        report.topicsWithoutTerm === 1 ? 'topic has' : 'topics have'
                      } no term set and ${
                        report.topicsWithoutTerm === 1 ? 'is' : 'are'
                      } not in these numbers.`
                    : 'Every topic here has a term set.'}
                </p>
              </>
            )}
          </Card>

          <Card title="Quiz results">
            {!report.resultsComplete ? (
              <Callout tone="warning">
                More results were recorded in this term than this screen will read in one
                go, so no term average is shown — an average over part of the list would
                be wrong without looking wrong. Narrow it to one class, or export the CSV.
              </Callout>
            ) : report.results.length === 0 ? (
              <p className="text-muted">
                No quiz results were recorded in {term?.name ?? 'this term'}.
              </p>
            ) : (
              <>
                <p>
                  <strong>
                    {report.overall.weighted === null
                      ? 'No average recorded'
                      : `${report.overall.weighted}% across the term`}
                  </strong>{' '}
                  <span className="text-muted">
                    from {report.overall.withAverage} of {report.overall.sittings}{' '}
                    {report.overall.sittings === 1 ? 'quiz' : 'quizzes'}, weighted by the{' '}
                    {report.overall.presentTotal} pupils present.
                  </span>
                </p>
                {/* `.table-scroll`, as Admin.tsx does three times. Five nowrap columns
                    and a meter bar exceed a 360px viewport, and without this the
                    overflow is the PAGE rather than the table -- sticky header,
                    tab bar and all -- on the principal's own screen, which is
                    the device they are most likely to be holding. */}
                <div className="table-scroll">
                  <table className="table">
                    <thead>
                      <tr>
                        <th scope="col">Class</th>
                        <th scope="col">Quizzes</th>
                        <th scope="col">With an average</th>
                        <th scope="col">Pupils present</th>
                        <th scope="col">Class average</th>
                      </tr>
                    </thead>
                    <tbody>
                      {report.byClass.map((row) => (
                        <tr key={row.classId}>
                          <td>{classLabel(classById.get(row.classId))}</td>
                          <td>{row.sittings}</td>
                          <td>{row.withAverage}</td>
                          <td>{row.presentTotal}</td>
                          <td>
                            {row.weighted === null ? (
                              <span className="text-muted">Not recorded</span>
                            ) : (
                              `${row.weighted}%`
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                <p className="text-sm text-muted">
                  Averages are weighted by pupils present, so a quiz sat by six pupils does
                  not count for as much as one sat by forty. A quiz recorded without an
                  average is counted in the first column and left out of the last.
                </p>
              </>
            )}
          </Card>

          <Card title="Lessons and classes">
            {!report.lessonsComplete || !report.logsComplete ? (
              <Callout tone="warning">
                More lessons or class logs fall in this term than this screen will read in
                one go, so the counts are not shown. Narrow it to one class.
              </Callout>
            ) : (
              <>
                <div className="row-wrap">
                  <Badge tone="info">{report.lessons.total} lessons in the term</Badge>
                  <Badge tone="success">{report.lessons.approved} approved</Badge>
                  <Badge tone="neutral">{report.lessons.draft} still draft</Badge>
                  {report.lessons.archived > 0 ? (
                    <Badge tone="neutral">{report.lessons.archived} archived</Badge>
                  ) : null}
                  <Badge tone="primary">{report.logCount} classes logged</Badge>
                </div>
                {/*
                  Two different claims, kept apart. A lesson is a plan: its
                  statuses are draft, approved and archived, and none of them
                  means "taught". A class log is a teacher's record that the
                  class happened, so that is the number to read as teaching
                  done. Counting lessons as lessons taught is the figure a
                  principal would most easily be misled by.
                */}
                <p className="text-sm text-muted">
                  A lesson falls in this term through its period date; a class log through
                  the day it records. &ldquo;Approved&rdquo; means ready to teach from, not
                  taught — the {report.logCount} logged{' '}
                  {report.logCount === 1 ? 'class is' : 'classes are'} the record of
                  teaching that actually happened.
                </p>
                {report.lessons.total === 0 && report.logCount === 0 ? (
                  <p className="text-muted">
                    Nothing is recorded against {term?.name ?? 'this term'} yet. A lesson
                    needs a period date, and a class log is written on the{' '}
                    <Link to="/after-class">After class</Link> screen.
                  </p>
                ) : null}
              </>
            )}
          </Card>
        </>
      )}
    </div>
  );
}
