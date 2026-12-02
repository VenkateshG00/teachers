/**
 * Reading back what you wrote down.
 *
 * `POST /api/class-logs` has been called from the After class screen since the
 * beginning; `GET /api/class-logs` had no caller at all. So a teacher could
 * write "the halving step is where they lose it" and never see that sentence
 * again — the only thing that ever surfaced it was the `recurring_mistake`
 * suggestion in the weekly review, which needs the same note on two or more
 * days before it says anything, and which forgets it the moment the week turns.
 * `GET /api/quiz-results` was in the same position.
 *
 * WHY A SCREEN OF ITS OWN, NOT A PANEL IN AFTER CLASS. After class is a form a
 * teacher fills in during the few minutes between periods; its three sections
 * are all one moment's work and it is already long. Reading back is the
 * opposite activity — done at the end of a day or a term, scrolled and paged,
 * with filters of its own — and putting a paged history under the form would
 * push the thing she came to do off the screen and reload it on every save.
 * The Review screen is not the place either: it is bounded to one week and
 * draws conclusions, where this one draws none and goes back as far as she has
 * written.
 *
 * EVERYTHING HERE IS HERS. `class_logs_select_own` and `quiz_results_select_own`
 * (0006) return only rows where `owner_id = auth.uid()`, with no administrator
 * override, so this screen cannot show a colleague's candid note about a lesson
 * that went badly even to the Super Admin. It never sends `?teacherId=`, which
 * is the one parameter that could ask for somebody else's.
 *
 * Results are CLASS-LEVEL. There are no per-pupil records anywhere in this
 * product, so every figure is shown with the number of pupils present as its
 * denominator rather than as a bare percentage.
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import { api } from '../lib/api.js';
import { useAppState } from '../lib/app-state.js';
import { useNavigate } from '../lib/router.js';
import {
  Badge, Button, Callout, Card, EmptyState, SelectField, SkeletonLines,
} from '../components/ui.js';
import { formatDateLabel } from '../../shared/time.js';
import { gradeLabel } from '../../shared/constants.js';

interface ClassRow { id: string; name: string; grade: string; section: string; subject_id: string }
interface Subject { id: string; name: string; name_te: string | null }
interface Term { id: string; name: string; start_date: string; end_date: string }
interface QuizListRow { id: string; title: string }

/** The shape of `LOG_FIELDS` in worker/routes/work.ts. Nothing else exists to read. */
interface ClassLog {
  id: string;
  class_id: string;
  subject_id: string;
  topic_id: string | null;
  term_id: string | null;
  lesson_id: string | null;
  taught_on: string;
  what_was_taught: string;
  what_worked: string;
  common_mistakes: string;
  next_step: string;
  created_at: string;
}

/** The select list of `GET /api/quiz-results`. */
interface QuizResult {
  id: string;
  quiz_id: string;
  class_id: string;
  term_id: string | null;
  taken_on: string;
  present_count: number;
  average_percent: number | null;
  notes: string;
}

/*
 * `ListQuerySchema` caps `limit` at `LIMITS.pageSize` (100) and REJECTS a larger
 * value rather than clamping it, so `?limit=200` is a 400 that this screen would
 * report as "Could not load your class history". The logs are paged with
 * `offset`; the smaller, far less numerous results are collected in bounded
 * passes, so a bad response cannot loop forever.
 */
const LOG_PAGE_SIZE = 50;
const FETCH_ALL_PAGE = 100;
const MAX_PAGES = 6;

async function fetchAllQuizzes(): Promise<QuizListRow[]> {
  const collected: QuizListRow[] = [];
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const response = await api.get<{ quizzes: QuizListRow[] }>(
      `/api/quizzes?scope=mine&limit=${FETCH_ALL_PAGE}&offset=${page * FETCH_ALL_PAGE}`,
    );
    collected.push(...response.quizzes);
    // A short page means the end; asking again would return nothing.
    if (response.quizzes.length < FETCH_ALL_PAGE) break;
  }
  return collected;
}

/** Returns the rows and whether the bound was hit, so truncation can be admitted. */
async function fetchResults(
  query: string,
): Promise<{ rows: QuizResult[]; truncated: boolean }> {
  const collected: QuizResult[] = [];
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const response = await api.get<{ results: QuizResult[] }>(
      `/api/quiz-results?limit=${FETCH_ALL_PAGE}&offset=${page * FETCH_ALL_PAGE}${query}`,
    );
    collected.push(...response.results);
    if (response.results.length < FETCH_ALL_PAGE) return { rows: collected, truncated: false };
  }
  return { rows: collected, truncated: true };
}

export function ClassHistoryScreen(): ReactNode {
  const { config, language } = useAppState();
  const navigate = useNavigate();
  const timezone = config?.timezone ?? 'Asia/Kolkata';

  // Reference data, loaded once: these do not change when a filter does.
  const [classes, setClasses] = useState<ClassRow[]>([]);
  const [subjects, setSubjects] = useState<Subject[]>([]);
  const [terms, setTerms] = useState<Term[]>([]);
  const [quizzes, setQuizzes] = useState<QuizListRow[]>([]);

  const [logs, setLogs] = useState<ClassLog[]>([]);
  const [results, setResults] = useState<QuizResult[]>([]);
  const [resultsTruncated, setResultsTruncated] = useState(false);

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Only the three parameters the route actually honours. `ListQuerySchema` is
  // `.strict()`, so inventing a fourth would be a 400 rather than an ignored hint.
  const [classId, setClassId] = useState('');
  const [termId, setTermId] = useState('');
  const [page, setPage] = useState(0);

  const filterQuery = useMemo(
    () => `${classId ? `&classId=${classId}` : ''}${termId ? `&termId=${termId}` : ''}`,
    [classId, termId],
  );

  const loadReference = useCallback(async (): Promise<void> => {
    try {
      const [classResponse, subjectResponse, termResponse, allQuizzes] = await Promise.all([
        /*
         * `status=archived` makes the classes route drop its `archived = false`
         * filter and return every class. History is mostly about the past, and
         * a log written for a class since archived would otherwise show no class
         * name at all — which reads as data loss rather than as an archived class.
         */
        api.get<{ classes: ClassRow[] }>('/api/classes?status=archived&limit=100'),
        api.get<{ subjects: Subject[] }>('/api/subjects'),
        api.get<{ terms: Term[] }>('/api/terms'),
        // A result names its quiz by id only, so the titles have to come from here.
        fetchAllQuizzes(),
      ]);
      setClasses(classResponse.classes);
      setSubjects(subjectResponse.subjects);
      setTerms(termResponse.terms);
      setQuizzes(allQuizzes);
    } catch {
      /*
         Deliberately not fatal. Without these the history still reads — it
         loses a class name and a quiz title, not the teacher's own words — so a
         failure here must not replace the page with an error.
      */
      setClasses([]);
      setSubjects([]);
      setTerms([]);
      setQuizzes([]);
    }
  }, []);

  const loadHistory = useCallback(async (): Promise<void> => {
    setLoading(true);
    setError(null);
    try {
      const [logResponse, resultResponse] = await Promise.all([
        api.get<{ logs: ClassLog[] }>(
          `/api/class-logs?limit=${LOG_PAGE_SIZE}&offset=${page * LOG_PAGE_SIZE}${filterQuery}`,
        ),
        fetchResults(filterQuery),
      ]);
      setLogs(logResponse.logs);
      setResults(resultResponse.rows);
      setResultsTruncated(resultResponse.truncated);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Could not load your class history.');
    } finally {
      setLoading(false);
    }
  }, [filterQuery, page]);

  useEffect(() => {
    void loadReference();
  }, [loadReference]);

  useEffect(() => {
    void loadHistory();
  }, [loadHistory]);

  const classLabel = useCallback(
    (id: string): string => {
      const row = classes.find((c) => c.id === id);
      if (!row) return 'Class';
      return row.section ? `${gradeLabel(row.grade)} ${row.section}` : gradeLabel(row.grade);
    },
    [classes],
  );

  const subjectName = useCallback(
    (id: string): string => {
      const subject = subjects.find((s) => s.id === id);
      if (!subject) return 'Subject';
      // The Telugu name when she is working in Telugu and one exists.
      return language === 'te' && subject.name_te ? subject.name_te : subject.name;
    },
    [subjects, language],
  );

  const quizTitle = useCallback(
    (id: string): string => quizzes.find((q) => q.id === id)?.title ?? 'Quiz',
    [quizzes],
  );

  /*
   * Results indexed by the class and the day they were taken, which is the only
   * join available: a quiz result carries no reference to a class log. That is
   * also exactly how a teacher thinks of them — "the test I gave 6B that
   * Tuesday" — so a log can show the results from its own lesson beneath it.
   * Every result is listed in full in its own section regardless, so one taken
   * on a day with no log is never hidden.
   */
  const resultsByClassDay = useMemo(() => {
    const index = new Map<string, QuizResult[]>();
    for (const result of results) {
      const key = `${result.class_id}|${result.taken_on}`;
      const bucket = index.get(key);
      if (bucket) bucket.push(result);
      else index.set(key, [result]);
    }
    return index;
  }, [results]);

  const hasMore = logs.length === LOG_PAGE_SIZE;
  const nothingAtAll = !loading && page === 0 && logs.length === 0 && results.length === 0;

  return (
    <div className="stack">
      <div>
        <h1>Class history</h1>
        <p className="text-muted">
          Everything you have written down after a class, newest first, with the results you
          recorded alongside it. Private to you — no colleague and no administrator can read it.
        </p>
      </div>

      {error ? <Callout tone="danger">{error}</Callout> : null}

      <Card title="Show">
        <div className="row">
          <div className="grow">
            <SelectField
              label="Class"
              value={classId}
              onChange={(value) => {
                setClassId(value);
                // A filter change invalidates the page number; staying on page 3
                // of a shorter list would look like an empty history.
                setPage(0);
              }}
              options={classes.map((c) => ({
                value: c.id,
                label: `${c.name} (Grade ${c.grade}${c.section})`,
              }))}
              placeholder="Every class"
            />
          </div>
          <div className="grow">
            <SelectField
              label="Term"
              value={termId}
              onChange={(value) => {
                setTermId(value);
                setPage(0);
              }}
              options={terms.map((t) => ({
                value: t.id,
                label: `${t.name} (${t.start_date} to ${t.end_date})`,
              }))}
              placeholder="Every term"
              hint="A log's term comes from the date it was taught, so older entries are included too."
            />
          </div>
        </div>
      </Card>

      {loading ? (
        <Card>
          <SkeletonLines count={6} />
        </Card>
      ) : nothingAtAll ? (
        <EmptyState
          title={
            classId || termId
              ? 'Nothing logged for that class or term'
              : 'You have not logged a class yet'
          }
          body="A minute after a lesson — what you covered, what worked, where they got stuck — is what this page reads back to you weeks later, when you teach the same topic again."
          action={
            <Button variant="primary" onClick={() => navigate('/after-class')}>
              Record a class log
            </Button>
          }
        />
      ) : (
        <>
          <Card
            title="What you logged"
            action={<Badge tone="neutral">{`Page ${page + 1}`}</Badge>}
          >
            {logs.length === 0 ? (
              <p className="text-muted">
                No class logs on this page. Go back to see the earlier ones.
              </p>
            ) : (
              <div className="stack">
                {logs.map((log) => {
                  const sameDay = resultsByClassDay.get(`${log.class_id}|${log.taught_on}`) ?? [];
                  return (
                    <div key={log.id} className="card">
                      <div className="row-between">
                        <strong>{formatDateLabel(log.taught_on, timezone)}</strong>
                        <div className="row-wrap">
                          <Badge tone="info">{classLabel(log.class_id)}</Badge>
                          <Badge tone="neutral">{subjectName(log.subject_id)}</Badge>
                        </div>
                      </div>

                      {/* Her own words, under the headings she wrote them under.
                          Only the fields she actually filled in are shown: four
                          empty headings on every entry would bury the one she used. */}
                      {log.what_was_taught ? (
                        <p>{log.what_was_taught}</p>
                      ) : (
                        <p className="text-muted">No description was written.</p>
                      )}
                      {log.what_worked ? (
                        <p className="text-sm">
                          <span className="text-muted">What worked: </span>
                          {log.what_worked}
                        </p>
                      ) : null}
                      {log.common_mistakes ? (
                        <p className="text-sm">
                          <span className="text-muted">Common mistakes: </span>
                          {log.common_mistakes}
                        </p>
                      ) : null}
                      {log.next_step ? (
                        <p className="text-sm">
                          <span className="text-muted">What to do next: </span>
                          {log.next_step}
                        </p>
                      ) : null}

                      {sameDay.length > 0 ? (
                        <p className="text-sm text-muted">
                          Also that day:{' '}
                          {sameDay
                            .map((result) =>
                              result.average_percent === null
                                ? `${quizTitle(result.quiz_id)} — ${result.present_count} pupils present, no average worked out`
                                : `${quizTitle(result.quiz_id)} — ${result.average_percent}% across ${result.present_count} pupils present`,
                            )
                            .join('; ')}
                          .
                        </p>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            )}
          </Card>

          <div className="row-wrap">
            <Button size="sm" disabled={page === 0} onClick={() => setPage(page - 1)}>
              ‹ Newer
            </Button>
            {/* A full page means there may be more. The route returns no total, so
                this cannot promise one; it offers the next page and the page after
                says whether it was there. */}
            <Button size="sm" disabled={!hasMore} onClick={() => setPage(page + 1)}>
              Older ›
            </Button>
          </div>

          <Card title="Class results">
            {resultsTruncated ? (
              <Callout tone="warning">
                Showing the {MAX_PAGES * FETCH_ALL_PAGE} most recent results. Choose a class or a
                term to narrow this down.
              </Callout>
            ) : null}
            {results.length === 0 ? (
              <p className="text-muted">
                No class results recorded{classId || termId ? ' for this selection' : ''} yet.
              </p>
            ) : (
              <div className="table-scroll">
                <table className="table">
                  <thead>
                    <tr>
                      <th scope="col">Date</th>
                      <th scope="col">Quiz</th>
                      <th scope="col">Class</th>
                      <th scope="col">Pupils present</th>
                      <th scope="col">Class average</th>
                      <th scope="col">Notes</th>
                    </tr>
                  </thead>
                  <tbody>
                    {results.map((result) => (
                      <tr key={result.id}>
                        <td>{formatDateLabel(result.taken_on, timezone)}</td>
                        <td>{quizTitle(result.quiz_id)}</td>
                        <td>{classLabel(result.class_id)}</td>
                        {/* The denominator, shown rather than implied: "14 of 31
                            present" reads very differently from "68%". */}
                        <td>{result.present_count}</td>
                        <td>
                          {result.average_percent === null ? (
                            <span className="text-muted">Not recorded</span>
                          ) : (
                            `${result.average_percent}%`
                          )}
                        </td>
                        <td>{result.notes || <span className="text-muted">—</span>}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Card>
        </>
      )}

      <Button variant="ghost" onClick={() => navigate('/after-class')}>
        Record another class log
      </Button>
    </div>
  );
}
