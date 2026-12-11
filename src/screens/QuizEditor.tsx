/**
 * The quiz editor: the one place a quiz can be fixed, approved, or thrown away.
 *
 * Three things here are load-bearing.
 *
 *  - APPROVAL IS CHECKED WITH THE SERVER'S OWN FUNCTION. The Approve button
 *    runs `validateQuizForApproval` from `shared/quiz.ts` — literally the same
 *    module `PATCH /api/quizzes/:id` runs before it will set the status — and
 *    stays disabled while it returns problems, listing them. The button
 *    therefore cannot be offered in a state the server would refuse, which is
 *    this project's worst recurring defect. The server still re-checks; this is
 *    a courtesy, not a security boundary.
 *
 *  - THE ANSWER KEY LIVES HERE AND NOWHERE ELSE A CLASS CAN SEE. This screen
 *    reads `GET /api/quizzes/:id`, the owner-only route that includes
 *    `question.answer`. The projector payload comes from a different endpoint
 *    that never copies it (see the header of `worker/routes/quizzes.ts`).
 *
 *  - A CHANGE HERE REACHES THE DOWNLOADED COPY of the linked lesson, and
 *    leaving with unsaved work asks first.
 *
 *  - A QUIZ THAT CANNOT BE READ CAN STILL BE DELETED. Before this screen, a
 *    quiz whose body failed validation was both unusable and undeletable. The
 *    editor falls back to a rename-and-delete view rather than an error page.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { api, ApiClientError } from '../lib/api.js';
import { useNavigate, useNavigationGuard, Link } from '../lib/router.js';
import { useMe } from '../lib/app-state.js';
import { REFRESH_MESSAGES, refreshAfterChange } from './Downloads-sync.js';
import { publishQuiz } from './QuizEditor-publish.js';
import {
  Badge, Button, Callout, Card, Dialog, SaveStatus, SelectField, SkeletonLines, TextArea,
  TextField,
} from '../components/ui.js';
import type { SaveState } from '../components/ui.js';
import { DiagramView } from '../components/Diagram.js';
import {
  QUESTION_TYPES, QUESTION_TYPE_LABELS, QuizBodySchema, blankQuizQuestion,
  totalPoints, validateQuizForApproval,
} from '../../shared/quiz.js';
import type { QuestionType, QuizAnswer, QuizBody, QuizQuestion } from '../../shared/quiz.js';
import { LANGUAGES, LANGUAGE_LABELS, LIMITS } from '../../shared/constants.js';
import type { ContentStatus, Language } from '../../shared/constants.js';
import type { BilingualText } from '../../shared/lesson.js';

/**
 * The owner-only row. A quiz reached through the shared library comes back from
 * `app_shared_quiz` instead and has no `class_id`, `status` or real `version`,
 * so those are optional here.
 */
interface QuizRow {
  id: string;
  title: string;
  subject_id: string;
  class_id?: string | null;
  topic_id?: string | null;
  term_id?: string | null;
  lesson_id?: string | null;
  body: unknown;
  status: ContentStatus;
  version: number;
}

const EMPTY_ANSWER: QuizAnswer = {
  choiceId: null,
  expected: null,
  rationale: null,
  criteria: [],
};

/** Letters for choice ids, which is what a teacher writes on the board. */
const CHOICE_IDS = ['a', 'b', 'c', 'd', 'e', 'f'] as const;

export function QuizEditorScreen({ quizId }: { quizId: string }): ReactNode {
  const navigate = useNavigate();
  const me = useMe();
  const [publishing, setPublishing] = useState(false);
  const [offlineNotice, setOfflineNotice] = useState<string | null>(null);

  const [title, setTitle] = useState('');
  const [body, setBody] = useState<QuizBody | null>(null);
  const [status, setStatus] = useState<ContentStatus>('draft');
  const [version, setVersion] = useState(0);
  const [lessonId, setLessonId] = useState<string | null>(null);
  const [isShared, setIsShared] = useState(false);
  /** Set when the stored body does not match `QuizBodySchema`. */
  const [unreadable, setUnreadable] = useState(false);

  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saveState, setSaveState] = useState<SaveState>('idle');
  const [saveError, setSaveError] = useState<string | undefined>(undefined);
  /** Set on a 409. Offers the reload the message asks for. */
  const [conflicted, setConflicted] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [serverProblems, setServerProblems] = useState<string[]>([]);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  /**
   * The server's own reason for refusing a delete, which is not a save error.
   *
   * Kept apart from `saveError` because that Callout is tied to `conflicted`
   * and its "Reopen it" button, and reopening is precisely the wrong advice
   * here: nothing is stale.
   */
  const [deleteRefusal, setDeleteRefusal] = useState<string | null>(null);

  // A ref, so the unload guard always sees the latest value without re-binding.
  const dirtyRef = useRef(false);
  /** Counts edits, so a save cannot mark clean what was typed while it ran. */
  const editsRef = useRef(0);

  const load = useCallback(async (): Promise<void> => {
    setLoading(true);
    setLoadError(null);
    try {
      const response = await api.get<{ quiz: QuizRow; shared?: boolean }>(`/api/quizzes/${quizId}`);
      setIsShared(Boolean(response.shared));
      setTitle(response.quiz.title);
      setStatus(response.quiz.status);
      setVersion(response.quiz.version);
      setLessonId(response.quiz.lesson_id ?? null);

      const parsed = QuizBodySchema.safeParse(response.quiz.body);
      if (parsed.success) {
        setBody(parsed.data);
        setUnreadable(false);
      } else {
        /*
         * A stored body that will not parse is exactly the quiz this screen was
         * written for. It is not editable question by question — there is no
         * trustworthy structure to edit — but the teacher must still be able to
         * rename it and get rid of it. `PATCH` only validates the body when the
         * body is sent, so a rename still works.
         */
        setBody(null);
        setUnreadable(true);
      }
      dirtyRef.current = false;
      setSaveState('idle');
    } catch (caught) {
      setLoadError(caught instanceof Error ? caught.message : 'Could not open this quiz.');
    } finally {
      setLoading(false);
    }
  }, [quizId]);

  useEffect(() => {
    void load();
  }, [load]);

  /** Warns before leaving with unsaved work. */
  useEffect(() => {
    const onBeforeUnload = (event: BeforeUnloadEvent): void => {
      if (!dirtyRef.current) return;
      event.preventDefault();
      // Several browsers still require this to show the prompt at all.
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, []);

  // Asked, not saved: saving an approved quiz changes what reaches a class.
  useNavigationGuard(
    () => !dirtyRef.current || window.confirm('Leave without saving your changes to this quiz?'),
  );

  /** The linked lesson's downloaded copy carries this quiz and its answers. */
  const refreshDownload = useCallback(async (): Promise<void> => {
    if (!lessonId) return;
    const result = await refreshAfterChange(api.get, me.user.id, lessonId);
    setOfflineNotice(REFRESH_MESSAGES[result]);
  }, [lessonId, me.user.id]);

  const publish = async (): Promise<void> => {
    setPublishing(true);
    try {
      setNotice(await publishQuiz({ get: api.get, post: api.post }, quizId, title));
    } catch (caught) {
      setNotice(caught instanceof Error ? caught.message : 'Could not publish that.');
    } finally {
      setPublishing(false);
    }
  };

  const markDirty = useCallback(() => {
    editsRef.current += 1;
    dirtyRef.current = true;
    setSaveState('unsaved');
    setNotice(null);
  }, []);

  const updateBody = useCallback(
    (update: (current: QuizBody) => QuizBody): void => {
      setBody((current) => (current ? update(current) : current));
      markDirty();
    },
    [markDirty],
  );

  const updateQuestion = useCallback(
    (index: number, update: (question: QuizQuestion) => QuizQuestion): void => {
      updateBody((current) => {
        const questions = [...current.questions];
        const existing = questions[index];
        if (!existing) return current;
        questions[index] = update(existing);
        return { ...current, questions };
      });
    },
    [updateBody],
  );

  /*
   * The same function the Worker runs in `PATCH /api/quizzes/:id` before it
   * will set the status to approved. Running it here is what lets the Approve
   * button be honestly disabled instead of failing on press.
   */
  const problems = useMemo(() => (body ? validateQuizForApproval(body) : []), [body]);

  const save = useCallback(
    async (nextStatus?: ContentStatus): Promise<void> => {
      // Approval is the one action that needs a readable body: the Worker parses
      // it with `QuizBodySchema` before it will check the questions. A rename or
      // a return to draft is sent without a body and works regardless.
      if (!body && nextStatus === 'approved') return;
      const edits = editsRef.current;
      setSaveState('saving');
      setSaveError(undefined);
    setConflicted(false);
      setServerProblems([]);
      try {
        const response = await api.patch<{ quiz: QuizRow }>(`/api/quizzes/${quizId}`, {
          // Exactly the keys `UpdateQuizSchema` allows, in camelCase. The schema
          // is `.strict()`, so one extra or snake_case key is a 400 the teacher
          // would read as "could not save" with no reason given.
          title: title.trim(),
          ...(body ? { body } : {}),
          ...(nextStatus ? { status: nextStatus } : {}),
          expectedVersion: version,
        });
        setVersion(response.quiz.version);
        setStatus(response.quiz.status);
        dirtyRef.current = editsRef.current !== edits;
        setSaveState(dirtyRef.current ? 'unsaved' : 'saved');
        void refreshDownload().catch(() => undefined);
        if (nextStatus === 'approved') {
          setNotice(
            'Approved. You can project this quiz in class, and record how the class did on After class.',
          );
        } else if (nextStatus === 'archived') {
          // Offered as the way out of the "has results" refusal below, so the
          // thing it protects is what the confirmation says.
          setNotice(
            'Archived. It is out of your lists and off After class, and every result recorded against it stays exactly as it is.',
          );
        } else if (nextStatus === 'draft') {
          setNotice('Back to a draft. It will not appear on After class until you approve it again.');
        }
      } catch (caught) {
        setSaveState('error');
        if (caught instanceof ApiClientError && caught.code === 'conflict') {
          /*
           * A dead end until now: the message said "reload" with no control
           * to do it, and `version` was left stale, so every later save 409ed
           * until the teacher reloaded by hand.
           */
          setSaveError(
            'This quiz changed somewhere else — on another device, most likely. Reopen it to see the newer version; anything you have typed here will be lost.',
          );
          setConflicted(true);
        } else if (caught instanceof ApiClientError && caught.code === 'offline') {
          setSaveError('You are offline. Your changes are still here; save again when you reconnect.');
        } else if (caught instanceof ApiClientError && caught.code === 'validation_failed') {
          /*
           * The server's own approval problems, surfaced in full. The local
           * check should have caught these, so if this list is ever non-empty
           * the two have drifted and the teacher sees the server's version
           * rather than a bare "could not save".
           */
          setServerProblems(Object.values(caught.fields));
          setSaveError('The server would not accept this quiz as approved.');
        } else {
          setSaveError(caught instanceof Error ? caught.message : 'Could not save.');
        }
      }
    },
    [body, quizId, title, version, refreshDownload],
  );

  const remove = async (): Promise<void> => {
    setDeleting(true);
    setSaveError(undefined);
    setDeleteRefusal(null);
    try {
      await api.delete(`/api/quizzes/${quizId}`);
      // The quiz is in the trash now, not destroyed, but it is out of every
      // list -- so leave the editor rather than showing one for a quiz that
      // no longer appears anywhere.
      dirtyRef.current = false;
      void refreshDownload().catch(() => undefined);
      navigate('/quizzes');
    } catch (caught) {
      /*
       * THE SERVER'S OWN SENTENCE FIRST, THE STATUS CODE SECOND.
       *
       * `DELETE /api/quizzes/:id` refuses a quiz that has recorded class
       * results, because trashing it would leave the term report and the CSV
       * export with a weighted average whose quiz has no readable title. The
       * refusal is a 409 with its own code, `quiz_has_results`, whose message
       * IS the sentence the teacher needs -- it tells them to archive instead.
       *
       * It briefly travelled as `conflict` with the copy in `fields.quiz`,
       * while shared/errors.ts was outside that change. Showing
       * `ERROR_MESSAGES.conflict` here was both false and a dead end: "that
       * change conflicts with the current version, reload and try again" --
       * nothing is stale, and reloading changes nothing. `fields.quiz` is still
       * read as a fallback so a Worker deployed before the code existed does
       * not regress to the generic message mid-rollout.
       *
       * Tested BEFORE any `code === 'conflict'` branch, here and in `save`
       * above, or the stale-version message swallows it again.
       */
      const refusal =
        caught instanceof ApiClientError
          ? caught.code === 'quiz_has_results'
            ? caught.message
            : caught.fields.quiz
          : undefined;
      if (refusal) {
        setDeleteRefusal(refusal);
      } else {
        setSaveState('error');
        setSaveError(caught instanceof Error ? caught.message : 'Could not delete this quiz.');
      }
      setDeleting(false);
      setConfirmDelete(false);
    }
  };

  if (loading) {
    return (
      <div className="stack">
        <h1>Quiz</h1>
        <Card>
          <SkeletonLines count={6} />
        </Card>
      </div>
    );
  }

  if (loadError) {
    return (
      <div className="stack">
        <h1>Quiz</h1>
        <Callout tone="danger">{loadError}</Callout>
        <div className="row-wrap">
          <Button onClick={() => void load()}>Try again</Button>
          <Link to="/quizzes" className="btn btn-ghost">
            Back to quizzes
          </Link>
        </div>
      </div>
    );
  }

  /*
   * A colleague's quiz, reached through the shared library. The Worker returned
   * a copy with every answer stripped in SQL, and RLS makes writes owner-only —
   * so every control below would fail. Read-only, said plainly, rather than
   * letting a teacher spend ten minutes on it and lose the work to "not found".
   */
  if (isShared) {
    return (
      <div className="stack">
        <h1>{title}</h1>
        <Callout tone="info">
          This quiz belongs to a colleague and was shared into the library. You can read it here,
          but only its owner can change or approve it — and the answer key is not shared.
        </Callout>
        {body ? <ReadOnlyQuestions body={body} /> : null}
        <Link to="/quizzes" className="btn btn-ghost">
          Back to quizzes
        </Link>
      </div>
    );
  }

  const titleInvalid = title.trim().length === 0;
  const noQuestions = body !== null && body.questions.length === 0;
  // `QuizBodySchema` requires at least one question, so saving an empty quiz is
  // a 400. Disabled with the reason shown, rather than letting it fail.
  const blockSave = titleInvalid || noQuestions;
  // An approved quiz stays approved when saved, so the server refuses a save
  // that would break it. Returning it to a draft is never refused.
  const breaksApproval = status === 'approved' && problems.length > 0;

  return (
    <div className="stack">
      <div className="row-between">
        <div>
          <h1>{title || 'Untitled quiz'}</h1>
          <p className="text-sm text-muted">
            <Badge tone={status === 'approved' ? 'success' : status === 'draft' ? 'warning' : 'neutral'}>
              {status === 'approved' ? 'Ready for class' : status === 'draft' ? 'Draft' : 'Archived'}
            </Badge>
            {body ? ` · ${body.questions.length} question${body.questions.length === 1 ? '' : 's'} · ${totalPoints(body)} marks` : ''}
            {lessonId ? ' · linked to a lesson' : ''}
          </p>
        </div>
        <SaveStatus state={saveState} error={saveError} />
      </div>

      {saveError ? (
        <Callout tone="danger">
          {saveError}
          {conflicted ? (
            <div className="row-wrap" style={{ marginTop: 'var(--space-3)' }}>
              <Button size="sm" onClick={() => window.location.reload()}>
                Reopen it
              </Button>
            </div>
          ) : null}
        </Callout>
      ) : null}
      {serverProblems.length > 0 ? (
        <Callout tone="danger">
          <ul>
            {serverProblems.map((problem) => (
              <li key={problem}>{problem}</li>
            ))}
          </ul>
        </Callout>
      ) : null}
      {notice ? <Callout tone="success">{notice}</Callout> : null}
      {offlineNotice ? <Callout tone="info">{offlineNotice}</Callout> : null}

      {unreadable ? (
        <>
          <Callout tone="warning">
            This quiz&rsquo;s questions could not be read — the saved structure does not match what
            the editor understands, which usually means it was stored by an older version of the
            app. It cannot be approved or projected. You can rename it so you recognise it, or
            delete it and draft a new one.
          </Callout>
          <Card title="Name">
            <TextField
              label="Quiz title"
              value={title}
              onChange={(value) => {
                setTitle(value);
                markDirty();
              }}
              maxLength={LIMITS.lessonTitleChars}
              error={titleInvalid ? 'A quiz needs a title.' : undefined}
            />
            <div className="row-wrap">
              <Button
                variant="primary"
                loading={saveState === 'saving'}
                disabled={titleInvalid}
                onClick={() => void save()}
              >
                Save the name
              </Button>
              {status === 'approved' ? (
                /* An approved quiz whose body cannot be read is the worst case
                   of all: it is offered on After class and would fail when
                   projected. Returning it to a draft takes it out of both, and
                   the server never refuses a status change to 'draft'. */
                <Button loading={saveState === 'saving'} onClick={() => void save('draft')}>
                  Return to draft
                </Button>
              ) : null}
              <Link to="/quizzes" className="btn btn-ghost">
                Back to quizzes
              </Link>
            </div>
          </Card>
        </>
      ) : null}

      {body ? (
        <>
          {status === 'approved' ? (
            <Callout tone="info">
              This quiz is approved and may already have results recorded against it. Changing or
              removing a question does not change those results, so a figure on Review can end up
              describing a question that is no longer here.
            </Callout>
          ) : null}

          {problems.length > 0 ? (
            <Callout tone="warning">
              <p>
                {problems.length === 1 ? 'One thing has' : `${problems.length} things have`}
                {status === 'approved'
                  ? ' to be fixed before changes to this approved quiz can be saved. Fix them, or return it to draft:'
                  : ' to be fixed before this quiz can be approved:'}
              </p>
              <ul>
                {problems.map((problem) => (
                  <li key={problem}>{problem}</li>
                ))}
              </ul>
            </Callout>
          ) : null}

          <Card title="The quiz">
            <TextField
              label="Quiz title"
              value={title}
              onChange={(value) => {
                setTitle(value);
                markDirty();
              }}
              maxLength={LIMITS.lessonTitleChars}
              error={titleInvalid ? 'A quiz needs a title.' : undefined}
            />
            <SelectField
              label="Language"
              value={body.language}
              options={LANGUAGES.map((value) => ({ value, label: LANGUAGE_LABELS[value] }))}
              onChange={(value) =>
                updateBody((current) => ({ ...current, language: value as Language }))
              }
              hint="Which columns you write in. Changing it hides the other language rather than deleting what you already typed."
            />
            <BilingualFields
              label="Instructions for the class (optional)"
              language={body.language}
              value={body.instructions}
              rows={2}
              onChange={(next) => updateBody((current) => ({ ...current, instructions: next }))}
            />
          </Card>

          {noQuestions ? (
            <Callout tone="warning">
              A quiz needs at least one question before it can be saved at all.
            </Callout>
          ) : null}

          {body.questions.map((question, index) => (
            <QuestionEditor
              key={question.id}
              question={question}
              index={index}
              count={body.questions.length}
              language={body.language}
              onChange={(update) => updateQuestion(index, update)}
              onMove={(direction) =>
                updateBody((current) => ({
                  ...current,
                  questions: moveItem(current.questions, index, direction),
                }))
              }
              onRemove={() =>
                updateBody((current) => ({
                  ...current,
                  questions: current.questions.filter((_, i) => i !== index),
                }))
              }
            />
          ))}

          <Card>
            <Button
              disabled={body.questions.length >= LIMITS.quizQuestions}
              onClick={() =>
                updateBody((current) => ({
                  ...current,
                  questions: [...current.questions, newQuestion(current.questions)],
                }))
              }
            >
              Add a question
            </Button>
            {body.questions.length >= LIMITS.quizQuestions ? (
              <p className="text-sm text-muted">
                {LIMITS.quizQuestions} questions is the limit for one quiz.
              </p>
            ) : null}
          </Card>

          <Card title="Save">
            <div className="row-wrap">
              <Button
                variant="primary"
                loading={saveState === 'saving'}
                disabled={blockSave || breaksApproval}
                onClick={() => void save()}
              >
                Save
              </Button>

              {status === 'approved' ? (
                /* Returning to draft is never refused by the server: no
                   structural check runs unless the result is approved. */
                <Button
                  loading={saveState === 'saving'}
                  disabled={blockSave}
                  onClick={() => void save('draft')}
                >
                  Return to draft
                </Button>
              ) : (
                <Button
                  variant="primary"
                  loading={saveState === 'saving'}
                  disabled={blockSave || problems.length > 0}
                  title={
                    problems.length > 0
                      ? 'Fix the problems listed above first.'
                      : 'Save and approve this quiz.'
                  }
                  onClick={() => void save('approved')}
                >
                  Save and approve
                </Button>
              )}

              {status === 'approved' ? (
                <>
                  <Button loading={publishing} onClick={() => void publish()}>
                    Publish to library
                  </Button>
                  <Link to={`/print/answers/${quizId}`} className="btn btn-ghost">
                    Print answer key
                  </Link>
                </>
              ) : null}

              <Link to="/quizzes" className="btn btn-ghost">
                Back to quizzes
              </Link>
            </div>
            <p className="text-sm text-muted">
              Approving is what makes a quiz usable: only an approved quiz can be projected in
              class or picked on After class.
            </p>
          </Card>
        </>
      ) : null}

      <Card title="Delete">
        <p className="text-muted">
          Deleting moves the quiz to your trash, where you can restore it for 7 days. A quiz with
          class results recorded against it cannot be deleted at all — it is part of the term&rsquo;s
          record.
        </p>

        {/*
         * The refusal, with the way out beside it.
         *
         * `fields.quiz` says to archive instead, so the button that archives is
         * here rather than leaving the teacher to find it in the Save card
         * above — the same reasoning as "Archive it instead" on the lesson
         * delete dialog.
         */}
        {deleteRefusal ? (
          <Callout tone="warning">
            <div className="stack-sm">
              <span>{deleteRefusal}</span>
              <Button
                size="sm"
                loading={saveState === 'saving'}
                onClick={() => {
                  setDeleteRefusal(null);
                  void save('archived');
                }}
              >
                Archive it instead
              </Button>
            </div>
          </Callout>
        ) : null}

        <Button variant="ghost" onClick={() => setConfirmDelete(true)}>
          Delete this quiz
        </Button>
      </Card>

      <Dialog
        title="Move this quiz to the trash?"
        open={confirmDelete}
        onClose={() => setConfirmDelete(false)}
      >
        {/* `quiz_results.quiz_id` is ON DELETE CASCADE in migration 0004, and
            the purge 7 days from now is what finally fires it — which is why
            the server refuses to trash a quiz that has any, rather than
            leaving a timer pointed at the term's record. */}
        <Callout tone="warning">
          “{title}” goes to your trash. You can restore it for 7 days; after that it is removed
          for good. If any class results are recorded against it, the delete is refused and you
          will be offered the archive instead.
        </Callout>
        <div className="row-wrap">
          <Button variant="danger" loading={deleting} onClick={() => void remove()}>
            Move to trash
          </Button>
          <Button variant="ghost" onClick={() => setConfirmDelete(false)}>
            Keep it
          </Button>
        </div>
      </Dialog>
    </div>
  );
}

/* ----------------------------------------------------------------- question */

function QuestionEditor({
  question,
  index,
  count,
  language,
  onChange,
  onMove,
  onRemove,
}: {
  readonly question: QuizQuestion;
  readonly index: number;
  readonly count: number;
  readonly language: Language;
  readonly onChange: (update: (question: QuizQuestion) => QuizQuestion) => void;
  readonly onMove: (direction: -1 | 1) => void;
  readonly onRemove: () => void;
}): ReactNode {
  const answer = question.answer ?? EMPTY_ANSWER;

  const setAnswer = (update: (current: QuizAnswer) => QuizAnswer): void => {
    onChange((current) => ({ ...current, answer: update(current.answer ?? EMPTY_ANSWER) }));
  };

  return (
    <div className="section-editor">
      <div className="section-editor-header">
        <div className="row-wrap">
          <strong>Question {index + 1}</strong>
          <Badge tone="neutral">{QUESTION_TYPE_LABELS[question.type]}</Badge>
        </div>
        <div className="row-wrap">
          <Button
            size="sm"
            variant="ghost"
            disabled={index === 0}
            aria-label={`Move question ${index + 1} up`}
            onClick={() => onMove(-1)}
          >
            ↑
          </Button>
          <Button
            size="sm"
            variant="ghost"
            disabled={index === count - 1}
            aria-label={`Move question ${index + 1} down`}
            onClick={() => onMove(1)}
          >
            ↓
          </Button>
          <Button size="sm" variant="ghost" onClick={onRemove}>
            Remove
          </Button>
        </div>
      </div>

      <div className="section-editor-body stack">
        <div className="row-wrap">
          <SelectField
            label="Type"
            value={question.type}
            options={QUESTION_TYPES.map((value) => ({
              value,
              label: QUESTION_TYPE_LABELS[value],
            }))}
            onChange={(value) => onChange((current) => retype(current, value as QuestionType))}
          />
          <TextField
            label="Marks"
            type="number"
            value={String(question.points)}
            onChange={(value) => onChange((current) => ({ ...current, points: clampPoints(value) }))}
            hint="1 to 20."
          />
        </div>

        <BilingualFields
          label={`Question ${index + 1}`}
          language={language}
          value={question.prompt}
          rows={3}
          onChange={(next) => onChange((current) => ({ ...current, prompt: next }))}
        />

        {question.type === 'multiple_choice' ? (
          <>
            <p className="bilingual-column-label">Choices</p>
            {question.choices.length === 0 ? (
              <p className="text-sm text-muted">
                A multiple-choice question needs at least two choices.
              </p>
            ) : null}
            {question.choices.map((choice, choiceIndex) => (
              <div key={choice.id} className="stack-sm">
                <BilingualFields
                  label={`Choice ${choice.id.toUpperCase()}`}
                  language={language}
                  value={choice.text}
                  rows={2}
                  onChange={(next) =>
                    onChange((current) => {
                      const choices = [...current.choices];
                      const existing = choices[choiceIndex];
                      if (!existing) return current;
                      choices[choiceIndex] = { ...existing, text: next };
                      return { ...current, choices };
                    })
                  }
                />
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() =>
                    onChange((current) => ({
                      ...current,
                      choices: current.choices.filter((c) => c.id !== choice.id),
                      // The marked answer must not be allowed to point at a
                      // choice that no longer exists: approval would be refused
                      // with "the marked answer is not one of the choices",
                      // which reads like a bug rather than a consequence.
                      answer: {
                        ...(current.answer ?? EMPTY_ANSWER),
                        choiceId:
                          (current.answer?.choiceId ?? null) === choice.id
                            ? null
                            : (current.answer?.choiceId ?? null),
                      },
                    }))
                  }
                >
                  Remove choice {choice.id.toUpperCase()}
                </Button>
              </div>
            ))}
            <Button
              size="sm"
              disabled={question.choices.length >= CHOICE_IDS.length}
              onClick={() =>
                onChange((current) => ({
                  ...current,
                  choices: [
                    ...current.choices,
                    { id: nextChoiceId(current.choices.map((c) => c.id)), text: { en: '', te: '' } },
                  ],
                }))
              }
            >
              Add a choice
            </Button>

            <SelectField
              label="The correct choice"
              value={answer.choiceId ?? ''}
              placeholder="Not marked yet"
              options={question.choices.map((choice) => ({
                value: choice.id,
                label: `${choice.id.toUpperCase()} — ${choice.text.en || choice.text.te || '(empty)'}`,
              }))}
              onChange={(value) => setAnswer((current) => ({ ...current, choiceId: value || null }))}
              hint="Needed before the quiz can be approved. The class never sees it: the projector payload is built without any answer at all."
            />
          </>
        ) : null}

        {question.type === 'short_answer' || question.type === 'oral' ? (
          <BilingualFields
            label="The expected answer"
            language={language}
            value={answer.expected ?? { en: '', te: '' }}
            rows={2}
            hint="Or the guidance you would use to mark it. Needed before the quiz can be approved."
            onChange={(next) => setAnswer((current) => ({ ...current, expected: next }))}
          />
        ) : null}

        {question.type === 'rubric' ? (
          <>
            <p className="bilingual-column-label">Scoring criteria</p>
            {answer.criteria.length === 0 ? (
              <p className="text-sm text-muted">
                A rubric question needs at least one criterion before the quiz can be approved.
              </p>
            ) : null}
            {answer.criteria.map((criterion, criterionIndex) => (
              <div key={criterionIndex} className="stack-sm">
                <BilingualFields
                  label={`Criterion ${criterionIndex + 1}`}
                  language={language}
                  value={criterion.criterion}
                  rows={2}
                  onChange={(next) =>
                    setAnswer((current) => {
                      const criteria = [...current.criteria];
                      const existing = criteria[criterionIndex];
                      if (!existing) return current;
                      criteria[criterionIndex] = { ...existing, criterion: next };
                      return { ...current, criteria };
                    })
                  }
                />
                <div className="row-wrap">
                  <TextField
                    label="Marks for this criterion"
                    type="number"
                    value={String(criterion.maxPoints)}
                    onChange={(value) =>
                      setAnswer((current) => {
                        const criteria = [...current.criteria];
                        const existing = criteria[criterionIndex];
                        if (!existing) return current;
                        criteria[criterionIndex] = { ...existing, maxPoints: clampPoints(value) };
                        return { ...current, criteria };
                      })
                    }
                  />
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() =>
                      setAnswer((current) => ({
                        ...current,
                        criteria: current.criteria.filter((_, i) => i !== criterionIndex),
                      }))
                    }
                  >
                    Remove criterion {criterionIndex + 1}
                  </Button>
                </div>
              </div>
            ))}
            <Button
              size="sm"
              disabled={answer.criteria.length >= 8}
              onClick={() =>
                setAnswer((current) => ({
                  ...current,
                  criteria: [...current.criteria, { criterion: { en: '', te: '' }, maxPoints: 1 }],
                }))
              }
            >
              Add a criterion
            </Button>
          </>
        ) : null}

        <BilingualFields
          label="Why this is the answer (optional)"
          language={language}
          value={answer.rationale ?? { en: '', te: '' }}
          rows={2}
          hint="Shown when you reveal the answer, never before."
          onChange={(next) => setAnswer((current) => ({ ...current, rationale: next }))}
        />

        {question.diagrams.length > 0 ? (
          <div className="stack-sm">
            <p className="bilingual-column-label">Diagrams</p>
            {/* Shown but not editable. A diagram is validated arithmetic (see
                shared/diagram.ts), and a half-built diagram editor here could
                produce one whose caption contradicts its own numbers. The
                diagrams are carried through every save untouched. */}
            {question.diagrams.map((diagram, diagramIndex) => (
              <DiagramView key={diagramIndex} diagram={diagram} />
            ))}
            <p className="text-sm text-muted">
              Diagrams are kept as they were drafted. To change one, ask the Assistant to redraft
              the question.
            </p>
          </div>
        ) : null}
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ helpers */

/**
 * Both languages side by side, or one, following the quiz's own language.
 *
 * Switching the quiz to one language hides the other column; it does not clear
 * it. A teacher who drafted bilingual questions and then switched to English
 * for a term would otherwise lose the Telugu on the next save.
 */
function BilingualFields({
  label,
  language,
  value,
  rows,
  hint,
  onChange,
}: {
  readonly label: string;
  readonly language: Language;
  readonly value: BilingualText;
  readonly rows: number;
  readonly hint?: string;
  readonly onChange: (next: BilingualText) => void;
}): ReactNode {
  const showEnglish = language === 'en' || language === 'both';
  const showTelugu = language === 'te' || language === 'both';

  return (
    <div className="bilingual-pair">
      {showEnglish ? (
        <div>
          <TextArea
            label={language === 'both' ? `${label} (English)` : label}
            value={value.en}
            rows={rows}
            lang="en"
            hint={hint}
            onChange={(next) => onChange({ ...value, en: next })}
          />
        </div>
      ) : null}
      {showTelugu ? (
        <div>
          <TextArea
            label={language === 'both' ? `${label} (తెలుగు)` : label}
            value={value.te}
            rows={rows}
            lang="te"
            hint={showEnglish ? undefined : hint}
            onChange={(next) => onChange({ ...value, te: next })}
          />
        </div>
      ) : null}
    </div>
  );
}

/** A colleague's shared quiz: readable, with no answer key in the payload. */
function ReadOnlyQuestions({ body }: { body: QuizBody }): ReactNode {
  return (
    <Card title={`${body.questions.length} question${body.questions.length === 1 ? '' : 's'}`}>
      <div className="stack-sm">
        {body.questions.map((question, index) => (
          <div key={question.id}>
            <p>
              {index + 1}. {question.prompt.en || question.prompt.te}
            </p>
            {question.choices.length > 0 ? (
              <p className="text-sm text-muted">
                {question.choices
                  .map((choice) => `${choice.id.toUpperCase()}) ${choice.text.en || choice.text.te}`)
                  .join('   ')}
              </p>
            ) : null}
          </div>
        ))}
      </div>
    </Card>
  );
}

/**
 * Changes a question's type.
 *
 * Choices are dropped when the new type is not multiple choice, because
 * `toPresentationQuiz` copies `choices` for every type — a short-answer
 * question that kept four stale options would project them in front of a class.
 */
function retype(question: QuizQuestion, type: QuestionType): QuizQuestion {
  if (type === question.type) return question;
  if (type === 'multiple_choice') return { ...question, type };
  return {
    ...question,
    type,
    choices: [],
    answer: { ...(question.answer ?? EMPTY_ANSWER), choiceId: null },
  };
}

/** The first unused letter, so an existing `answer.choiceId` keeps its meaning. */
function nextChoiceId(used: readonly string[]): string {
  return CHOICE_IDS.find((id) => !used.includes(id)) ?? `x${used.length}`;
}

/**
 * A new question's id.
 *
 * Ids are never reused or renumbered: `quiz_question_results.question_id`
 * stores them, so recycling an id would attach an old result to a new question.
 */
// The blank-question shape lives in shared/quiz.ts, because this was one of
// three copies of it and the id numbering decides which question a pupil's
// stored result belongs to.
const newQuestion = blankQuizQuestion;

/** The schema allows 1 to 20, so the field cannot offer anything else. */
function clampPoints(raw: string): number {
  const parsed = Number.parseInt(raw, 10);
  if (Number.isNaN(parsed)) return 1;
  return Math.min(20, Math.max(1, parsed));
}

function moveItem<T>(items: readonly T[], index: number, direction: -1 | 1): T[] {
  const next = [...items];
  const target = index + direction;
  if (target < 0 || target >= next.length) return next;
  const a = next[index];
  const b = next[target];
  if (a === undefined || b === undefined) return next;
  next[index] = b;
  next[target] = a;
  return next;
}
