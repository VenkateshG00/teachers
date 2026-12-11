/**
 * The quizzes a teacher has made.
 *
 * WHY THIS SCREEN EXISTS. A quiz could be created but never opened again.
 * `POST /api/quizzes` had one caller (saving an Assistant draft), which then
 * approved it unreviewed, and nothing in the interface reached
 * `GET /api/quizzes/:id`, `PATCH` or `DELETE`. Three consequences, all
 * classroom-visible:
 *
 *   - The Assistant's own failure message said "open it and check every
 *     question has an answer". Nothing could open it.
 *   - After class says "Approve a quiz and you can record how the class did",
 *     pointing at a control that did not exist — so no result was ever
 *     recorded, and Review's results stayed empty.
 *   - A quiz that fails `validateQuizForApproval` was unusable AND
 *     undeletable: it sat in the database forever with no way to fix or remove
 *     it.
 *
 * The list is deliberately status-first, because the only question a teacher
 * has here is "is this one ready to use in class?".
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import { api } from '../lib/api.js';
import { useAppState, useMe } from '../lib/app-state.js';
import { refreshAfterChange } from './Downloads-sync.js';
import {
  Badge, Button, Callout, Card, Dialog, EmptyState, SelectField, SkeletonLines,
} from '../components/ui.js';
import { Link } from '../lib/router.js';
import { gradeLabel } from '../../shared/constants.js';
import type { ContentStatus } from '../../shared/constants.js';

/**
 * Exactly the columns `QUIZ_LIST_FIELDS` selects in `worker/routes/quizzes.ts`.
 * `body` is NOT among them, which is why nothing on this screen can judge
 * whether a draft would pass approval — that decision lives in the editor,
 * where the body is loaded. See the note on the Open button below.
 */
interface QuizListRow {
  id: string;
  title: string;
  subject_id: string;
  class_id: string | null;
  topic_id: string | null;
  term_id: string | null;
  lesson_id: string | null;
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
  approved: 'Ready for class',
  archived: 'Archived',
};

const STATUS_TONES: Record<ContentStatus, 'neutral' | 'success' | 'warning'> = {
  draft: 'warning',
  approved: 'success',
  archived: 'neutral',
};

/**
 * Every quiz the teacher owns, in pages.
 *
 * `ListQuerySchema` caps `limit` at `LIMITS.pageSize` (100) and REJECTS a
 * larger value rather than clamping it, so asking for 200 is a 400 and the
 * screen would show "Could not load your quizzes" — the same mistake the
 * syllabus screen records. Bounded at `MAX_PAGES` so a bad response cannot
 * loop forever.
 */
const PAGE_SIZE = 100;
const MAX_PAGES = 6;

async function fetchAllQuizzes(): Promise<QuizListRow[]> {
  const collected: QuizListRow[] = [];
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const response = await api.get<{ quizzes: QuizListRow[] }>(
      `/api/quizzes?scope=mine&limit=${PAGE_SIZE}&offset=${page * PAGE_SIZE}`,
    );
    collected.push(...response.quizzes);
    // A short page means the end; asking again would return nothing.
    if (response.quizzes.length < PAGE_SIZE) break;
  }
  return collected;
}

export function QuizzesScreen(): ReactNode {
  const { language } = useAppState();
  const me = useMe();

  const [quizzes, setQuizzes] = useState<QuizListRow[]>([]);
  const [subjects, setSubjects] = useState<Subject[]>([]);
  const [classes, setClasses] = useState<ClassRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [status, setStatus] = useState<'' | ContentStatus>('');
  const [subjectId, setSubjectId] = useState('');

  const [deleting, setDeleting] = useState<QuizListRow | null>(null);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(async (): Promise<void> => {
    setLoading(true);
    setError(null);
    try {
      const [subjectResponse, classResponse, allQuizzes] = await Promise.all([
        api.get<{ subjects: Subject[] }>('/api/subjects'),
        /*
           `status=archived` makes the route drop its `archived = false` filter and
           return every class, archived ones included. Without it a lesson or quiz
           still attached to a class the teacher has since archived showed NO class
           at all -- `classLabel` found no match and returned null -- which reads
           as data loss rather than as an archived class.
        */
        api.get<{ classes: ClassRow[] }>('/api/classes?status=archived&limit=100'),
        fetchAllQuizzes(),
      ]);
      setSubjects(subjectResponse.subjects);
      setClasses(classResponse.classes);
      setQuizzes(allQuizzes);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Could not load your quizzes.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const subjectName = useCallback(
    (id: string): string => {
      const subject = subjects.find((s) => s.id === id);
      if (!subject) return 'Subject';
      // The Telugu name when the teacher is working in Telugu and one exists.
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

  /*
   * Filtered here rather than in the request. Every quiz is already loaded for
   * the counts below, and the counts have to be over ALL of them — a teacher
   * filtering to drafts still needs to see that two are ready for class.
   */
  const visible = useMemo(() => {
    const filtered = quizzes.filter(
      (q) => (!status || q.status === status) && (!subjectId || q.subject_id === subjectId),
    );
    return [...filtered].sort((a, b) => b.updated_at.localeCompare(a.updated_at));
  }, [quizzes, status, subjectId]);

  const counts = useMemo(() => {
    const tally = { draft: 0, approved: 0, archived: 0 };
    for (const quiz of quizzes) tally[quiz.status] += 1;
    return tally;
  }, [quizzes]);

  /** Subjects that actually have a quiz, so the picker is not mostly dead. */
  const subjectsInUse = useMemo(() => {
    const used = new Set(quizzes.map((q) => q.subject_id));
    return subjects.filter((s) => used.has(s.id));
  }, [quizzes, subjects]);

  const remove = async (quiz: QuizListRow): Promise<void> => {
    setBusy(true);
    setActionError(null);
    try {
      await api.delete(`/api/quizzes/${quiz.id}`);
      // A downloaded copy of the linked lesson still holds this quiz.
      if (quiz.lesson_id) {
        void refreshAfterChange(api.get, me.user.id, quiz.lesson_id).catch(() => undefined);
      }
      setDeleting(null);
      setNotice(`“${quiz.title}” was deleted.`);
      await load();
    } catch (caught) {
      setActionError(caught instanceof Error ? caught.message : 'Could not delete that quiz.');
    } finally {
      setBusy(false);
    }
  };

  if (loading) {
    return (
      <div className="stack">
        <h1>Quizzes</h1>
        <Card>
          <SkeletonLines count={5} />
        </Card>
      </div>
    );
  }

  if (error) {
    return (
      <div className="stack">
        <h1>Quizzes</h1>
        <Callout tone="danger">{error}</Callout>
        <Button onClick={() => void load()}>Try again</Button>
      </div>
    );
  }

  return (
    <div className="stack">
      <div className="row-between">
        <h1>Quizzes</h1>
        {counts.approved > 0 ? (
          <Badge tone="success">{counts.approved} ready for class</Badge>
        ) : null}
      </div>

      <p className="text-muted">
        A quiz has to be approved before you can project it in class or record how the class did.
        Open one to check its questions and answers, then approve it.
      </p>

      {notice ? <Callout tone="success">{notice}</Callout> : null}

      {counts.draft > 0 ? (
        <Callout tone="info">
          {counts.draft === 1 ? 'One quiz is' : `${counts.draft} quizzes are`} still a draft. A
          draft cannot be projected in class and does not appear on After class.
        </Callout>
      ) : null}

      <Card title="Show">
        <div className="row-wrap">
          <SelectField
            label="Status"
            value={status}
            options={[
              { value: '', label: `All quizzes (${quizzes.length})` },
              { value: 'draft', label: `Drafts (${counts.draft})` },
              { value: 'approved', label: `Ready for class (${counts.approved})` },
              { value: 'archived', label: `Archived (${counts.archived})` },
            ]}
            onChange={(value) => setStatus(value as '' | ContentStatus)}
          />
          <SelectField
            label="Subject"
            value={subjectId}
            options={[
              { value: '', label: 'All subjects' },
              ...subjectsInUse.map((s) => ({ value: s.id, label: subjectName(s.id) })),
            ]}
            onChange={setSubjectId}
            hint={
              subjectsInUse.length < subjects.length
                ? 'Only subjects you have a quiz for are listed.'
                : undefined
            }
          />
        </div>
      </Card>

      {visible.length === 0 ? (
        <EmptyState
          title={quizzes.length === 0 ? 'No quizzes yet' : 'Nothing matches that filter'}
          body={
            quizzes.length === 0
              ? 'The Assistant can draft a quiz from a topic, and it lands here for you to check and approve. Once approved you can project it in class and record how the class did afterwards.'
              : 'Try a different status or subject.'
          }
          action={
            quizzes.length === 0 ? (
              <Link to="/assistant" className="btn btn-primary">
                Draft a quiz
              </Link>
            ) : (
              <Button
                onClick={() => {
                  setStatus('');
                  setSubjectId('');
                }}
              >
                Clear the filter
              </Button>
            )
          }
        />
      ) : (
        <Card title={status ? STATUS_LABELS[status] : 'Your quizzes'}>
          <div className="stack-sm">
            {visible.map((quiz) => (
              <div key={quiz.id} className="row-between">
                <div>
                  <p>
                    {quiz.title} <Badge tone={STATUS_TONES[quiz.status]}>{STATUS_LABELS[quiz.status]}</Badge>
                  </p>
                  <p className="text-sm text-muted">
                    {subjectName(quiz.subject_id)}
                    {classLabel(quiz.class_id) ? ` · ${classLabel(quiz.class_id)}` : ''}
                    {quiz.lesson_id ? ' · linked to a lesson' : ''}
                    {` · changed ${formatDate(quiz.updated_at)}`}
                  </p>
                </div>
                <div className="row-wrap">
                  {/*
                    Open rather than Approve. Approval is refused by the server
                    unless every question has a usable answer, and this row has
                    no `body` to check that against — an Approve button here
                    would be the project's recurring defect, a control that
                    sometimes cannot work. The editor has the body, runs the
                    same check the server runs, and disables its own button.
                  */}
                  <Link to={`/quizzes/${quiz.id}`} className="btn btn-primary btn-sm">
                    {quiz.status === 'draft' ? 'Check and approve' : 'Open'}
                  </Link>
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => {
                      setActionError(null);
                      setNotice(null);
                      setDeleting(quiz);
                    }}
                  >
                    Delete
                  </Button>
                </div>
              </div>
            ))}
          </div>
        </Card>
      )}

      <Dialog
        title="Delete this quiz?"
        open={deleting !== null}
        onClose={() => {
          setDeleting(null);
          setActionError(null);
        }}
      >
        {actionError ? <Callout tone="danger">{actionError}</Callout> : null}
        <p>
          “{deleting?.title}” will be removed.
        </p>
        {/*
          This Callout was a warning and is now an explanation, because the
          thing it warned about can no longer happen.
          `quiz_results.quiz_id` is ON DELETE CASCADE (migration 0004), so a
          hard delete took the class results with it and Review quietly stopped
          counting them. Since the trash (0030) the server REFUSES to delete a
          quiz that has results at all -- they are the school's record of a
          sitting that really happened, and a 7-day timer is no way to lose
          them. A quiz without results goes to the trash like anything else.
        */}
        <Callout tone="info">
          This quiz goes to your trash, and you can restore it for 7 days. If you have recorded
          class results against it, it cannot be deleted at all &mdash; archive it instead, and
          the results stay accurate in Review and the term report.
        </Callout>
        <div className="row-wrap">
          <Button
            variant="primary"
            loading={busy}
            onClick={() => {
              if (deleting) void remove(deleting);
            }}
          >
            Yes, delete it
          </Button>
          <Button variant="ghost" onClick={() => setDeleting(null)}>
            Keep it
          </Button>
        </div>
      </Dialog>
    </div>
  );
}

/** A date a teacher reads, not an ISO timestamp. */
function formatDate(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return 'recently';
  return date.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
}
