/**
 * After the lesson: record what happened.
 *
 * This closes the loop the brief describes — "Let the teacher quickly record
 * what was taught, what worked, common mistakes, and what to do next", record a
 * class-level result, and carry an unfinished topic forward. Without it the
 * Review screen has nothing to report on, because nothing writes the records it
 * reads.
 *
 * It is deliberately one screen with three short sections rather than three
 * separate destinations: a teacher fills this in during the few minutes between
 * periods, and the three things belong to the same moment.
 */

import { useCallback, useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { api } from '../lib/api.js';
import { useAppState } from '../lib/app-state.js';
import { useNavigate, useRoute } from '../lib/router.js';
import {
  Badge, Button, Callout, Card, SelectField, SkeletonLines, TextArea, TextField,
} from '../components/ui.js';
import { todayInZone, addDays } from '../../shared/time.js';
import { QuizBodySchema, validateQuizResult } from '../../shared/quiz.js';
import type { QuizBody } from '../../shared/quiz.js';

interface ClassRow { id: string; name: string; grade: string; section: string; subject_id: string }
interface Topic { id: string; title: string; subject_id: string; status: string }
interface Quiz { id: string; title: string; subject_id: string; class_id: string | null }

const CARRY_REASONS = [
  { value: 'ran_out_of_time', label: 'Ran out of time' },
  { value: 'not_covered', label: 'Not covered' },
  { value: 'class_cancelled', label: 'Class was cancelled' },
  { value: 'needs_revision', label: 'Taught, but needs revisiting' },
] as const;

export function AfterClassScreen(): ReactNode {
  const { config } = useAppState();
  const route = useRoute();
  const navigate = useNavigate();
  const timezone = config?.timezone ?? 'Asia/Kolkata';
  const today = todayInZone(timezone);

  const [classes, setClasses] = useState<ClassRow[]>([]);
  const [topics, setTopics] = useState<Topic[]>([]);
  const [quizzes, setQuizzes] = useState<Quiz[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // --- the class log ---
  /*
   * `?lesson=` is the one Class Mode sends; `?class=` and `?topic=` are kept
   * because Today and the Planner link here with them directly.
   */
  const lessonParam = route.search.get('lesson');
  const [lessonId, setLessonId] = useState<string | null>(lessonParam);
  const [classId, setClassId] = useState(route.search.get('class') ?? '');
  const [topicId, setTopicId] = useState(route.search.get('topic') ?? '');
  const [taughtOn, setTaughtOn] = useState(today);
  const [whatWasTaught, setWhatWasTaught] = useState('');
  const [whatWorked, setWhatWorked] = useState('');
  const [commonMistakes, setCommonMistakes] = useState('');
  const [nextStep, setNextStep] = useState('');
  const [savingLog, setSavingLog] = useState(false);

  // --- the class result ---
  const [quizId, setQuizId] = useState('');
  const [quizBody, setQuizBody] = useState<QuizBody | null>(null);
  const [presentCount, setPresentCount] = useState('');
  const [averagePercent, setAveragePercent] = useState('');
  const [resultNotes, setResultNotes] = useState('');
  const [questionCounts, setQuestionCounts] = useState<Record<string, { correct: string; incorrect: string }>>({});
  const [savingResult, setSavingResult] = useState(false);
  const [resultProblems, setResultProblems] = useState<string[]>([]);

  // --- carry forward ---
  const [carryTopicId, setCarryTopicId] = useState('');
  const [carryReason, setCarryReason] = useState<string>('ran_out_of_time');
  const [carryTo, setCarryTo] = useState(addDays(today, 1));
  const [carryNote, setCarryNote] = useState('');
  const [savingCarry, setSavingCarry] = useState(false);

  const selectedClass = classes.find((c) => c.id === classId);

  const load = useCallback(async (): Promise<void> => {
    setLoading(true);
    try {
      const [classList, quizList] = await Promise.all([
        api.get<{ classes: ClassRow[] }>('/api/classes'),
        api.get<{ quizzes: Quiz[] }>('/api/quizzes?scope=mine&status=approved&limit=100'),
      ]);
      setClasses(classList.classes);
      setQuizzes(quizList.quizzes);
      /*
       * NO DEFAULT TO THE FIRST CLASS. `classes[0]` meant that a teacher who
       * did not notice the select had silently filed her lesson against
       * whichever class happens to sort first -- a wrong row that looks
       * entirely normal afterwards and that nothing downstream can detect.
       * An unset select with `Save` disabled is the honest state; the
       * pre-selection below fills it in when we actually know the answer.
       */
      setError(null);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Could not load your classes.');
    } finally {
      setLoading(false);
    }
  }, []);

  /*
   * What the lesson itself says.
   *
   * The presentation payload cannot answer this: `shared/present.ts` strips the
   * ids deliberately -- it is the boundary that decides what may reach a
   * projector -- so widening it to save a request here would be trading a
   * security boundary for one fetch. The lesson row has class_id, topic_id and
   * period_date, and one GET is the right price.
   *
   * Failure is silent on purpose: an unresolved lesson leaves the teacher with
   * the ordinary empty form, which is exactly where she was before. Offline,
   * that is the only possible outcome anyway.
   */
  useEffect(() => {
    if (!lessonParam) return;
    let cancelled = false;
    void api
      .get<{ lesson: { class_id: string | null; topic_id: string | null; period_date: string | null } }>(
        `/api/lessons/${lessonParam}`,
      )
      .then(({ lesson }) => {
        if (cancelled) return;
        setLessonId(lessonParam);
        if (lesson.class_id) setClassId((current) => current || lesson.class_id!);
        if (lesson.topic_id) setTopicId((current) => current || lesson.topic_id!);
        if (lesson.period_date) setTaughtOn(lesson.period_date);
      })
      .catch(() => {
        /* The form stays empty, which is where it started. */
      });
    return () => {
      cancelled = true;
    };
  }, [lessonParam]);

  useEffect(() => {
    void load();
  }, [load]);

  // Topics follow the chosen class's subject, so the lists stay short.
  useEffect(() => {
    if (!selectedClass) return;
    void api
      .get<{ topics: Topic[] }>(`/api/topics?subjectId=${selectedClass.subject_id}`)
      .then((t) => setTopics(t.topics))
      .catch(() => setTopics([]));
  }, [selectedClass]);

  // Load the chosen quiz so per-question entry knows the real questions, and so
  // the aggregate can be validated against them before it is sent.
  useEffect(() => {
    if (!quizId) {
      setQuizBody(null);
      return;
    }
    void api
      .get<{ quiz: { body: unknown } }>(`/api/quizzes/${quizId}`)
      .then((response) => {
        const parsed = QuizBodySchema.safeParse(response.quiz.body);
        setQuizBody(parsed.success ? parsed.data : null);
      })
      .catch(() => setQuizBody(null));
  }, [quizId]);

  const saveLog = async (): Promise<void> => {
    if (!selectedClass) return;
    setSavingLog(true);
    setError(null);
    try {
      await api.post('/api/class-logs', {
        classId,
        subjectId: selectedClass.subject_id,
        topicId: topicId || null,
        termId: null,
        /*
         * The lesson this log is about, when we know it. It was hardcoded
         * `null`, so a class log could never be tied back to the lesson it
         * describes -- which is precisely what Class history is for when the
         * same topic comes round next year. `CreateClassLogSchema` has always
         * accepted it.
         */
        lessonId,
        taughtOn,
        whatWasTaught: whatWasTaught.trim(),
        whatWorked: whatWorked.trim(),
        commonMistakes: commonMistakes.trim(),
        nextStep: nextStep.trim(),
      });

      // Marking the topic taught is what makes syllabus coverage in the weekly
      // review mean something.
      if (topicId) {
        await api
          .patch(`/api/topics/${topicId}/progress`, { status: 'taught' })
          .catch(() => undefined);
      }

      setNotice('Class log saved. It will appear in this week’s review.');
      setWhatWasTaught('');
      setWhatWorked('');
      setCommonMistakes('');
      setNextStep('');
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Could not save the class log.');
    } finally {
      setSavingLog(false);
    }
  };

  const saveResult = async (): Promise<void> => {
    if (!quizId || !classId) return;
    setResultProblems([]);

    const present = Number(presentCount);
    if (!Number.isInteger(present) || present < 0) {
      setResultProblems(['Enter how many pupils were present.']);
      return;
    }

    const counts = Object.entries(questionCounts)
      .filter(([, v]) => v.correct !== '' || v.incorrect !== '')
      .map(([questionId, v]) => ({
        questionId,
        correctCount: Number(v.correct || 0),
        incorrectCount: Number(v.incorrect || 0),
      }));

    const result = {
      presentCount: present,
      averagePercent: averagePercent === '' ? null : Number(averagePercent),
      questionCounts: counts,
      notes: resultNotes.trim(),
    };

    // Validate locally against the real quiz first, so an obvious mistake such
    // as "30 answers from 25 pupils" is caught before a round trip. The server
    // checks the same thing again.
    if (quizBody) {
      const problems = validateQuizResult(result, quizBody);
      if (problems.length > 0) {
        setResultProblems(problems);
        return;
      }
    }

    setSavingResult(true);
    setError(null);
    try {
      await api.post('/api/quiz-results', {
        quizId,
        classId,
        termId: null,
        takenOn: taughtOn,
        result,
      });
      setNotice('Class result recorded.');
      setPresentCount('');
      setAveragePercent('');
      setResultNotes('');
      setQuestionCounts({});
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Could not save the result.');
    } finally {
      setSavingResult(false);
    }
  };

  const saveCarryForward = async (): Promise<void> => {
    if (!carryTopicId) return;
    setSavingCarry(true);
    setError(null);
    try {
      await api.post('/api/carry-forward', {
        topicId: carryTopicId,
        fromPeriodDate: taughtOn,
        toPeriodDate: carryTo,
        // The planner resolves this to a real period; recording the date is what
        // matters for the review, and the original date is preserved server-side.
        toPeriodKey: `pending:${carryTo}`,
        reason: carryReason,
        note: carryNote.trim(),
      });
      setNotice('Carried forward. It will appear in the weekly review until it is taught.');
      setCarryNote('');
      setCarryTopicId('');
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Could not carry the topic forward.');
    } finally {
      setSavingCarry(false);
    }
  };

  if (loading) {
    return (
      <div className="stack workspace-form">
        <h1>After class</h1>
        <Card><SkeletonLines count={5} /></Card>
      </div>
    );
  }

  if (classes.length === 0) {
    return (
      <div className="stack workspace-form">
        <h1>After class</h1>
        <Callout tone="info">
          Add a class first. Once you have one, this is where you record what you taught and how
          it went.
        </Callout>
        <Button variant="primary" onClick={() => navigate('/planner')}>
          Go to the planner
        </Button>
      </div>
    );
  }

  return (
    <div className="stack workspace-form">
      <div>
        <h1>After class</h1>
        <p className="text-muted">
          A minute now makes the weekly review worth reading. Everything here is private to you.
        </p>
      </div>

      {error ? <Callout tone="danger">{error}</Callout> : null}
      {notice ? <Callout tone="success">{notice}</Callout> : null}

      <Card title="Which class?">
        <div className="row">
          <div className="grow">
            <SelectField
              label="Class"
              value={classId}
              onChange={setClassId}
              options={classes.map((c) => ({
                value: c.id,
                label: `${c.name} (Grade ${c.grade}${c.section})`,
              }))}
            />
          </div>
          <div className="grow">
            <TextField label="Date taught" type="date" value={taughtOn} onChange={setTaughtOn} />
          </div>
        </div>
      </Card>

      <Card title="What happened">
        {topics.length > 0 ? (
          <SelectField
            label="Topic"
            value={topicId}
            onChange={setTopicId}
            options={topics.map((t) => ({ value: t.id, label: t.title }))}
            placeholder="Not linked to a syllabus topic"
            hint="Choosing a topic marks it taught and counts towards syllabus coverage."
          />
        ) : null}

        <TextArea
          label="What was taught"
          value={whatWasTaught}
          onChange={setWhatWasTaught}
          rows={3}
          placeholder="Multiplication as repeated addition, with the pencil groups on the board."
        />
        <TextArea
          label="What worked"
          value={whatWorked}
          onChange={setWhatWorked}
          rows={2}
          placeholder="The real objects held attention far better than the drawing."
        />
        <TextArea
          label="Common mistakes"
          value={commonMistakes}
          onChange={setCommonMistakes}
          rows={2}
          hint="Noted on two or more days, this becomes a recurring misconception in the review."
        />
        <TextArea
          label="What to do next"
          value={nextStep}
          onChange={setNextStep}
          rows={2}
        />

        <Button
          variant="primary"
          onClick={() => void saveLog()}
          loading={savingLog}
          disabled={!classId || !whatWasTaught.trim()}
        >
          Save class log
        </Button>
      </Card>

      <Card title="Class result (optional)">
        {quizzes.length === 0 ? (
          <p className="text-muted">
            No approved quizzes yet. Approve a quiz and you can record how the class did.
          </p>
        ) : (
          <>
            <SelectField
              label="Quiz"
              value={quizId}
              onChange={setQuizId}
              options={quizzes.map((q) => ({ value: q.id, label: q.title }))}
              placeholder="Choose a quiz"
            />

            {quizId ? (
              <>
                <div className="row">
                  <div className="grow">
                    <TextField
                      label="Pupils present"
                      type="number"
                      value={presentCount}
                      onChange={setPresentCount}
                      hint="Reports show this as the denominator rather than implying one."
                    />
                  </div>
                  <div className="grow">
                    <TextField
                      label="Class average %"
                      type="number"
                      value={averagePercent}
                      onChange={setAveragePercent}
                      hint="Leave blank if you did not work one out."
                    />
                  </div>
                </div>

                {quizBody ? (
                  <details>
                    <summary className="field-label">
                      Per-question counts (optional, {quizBody.questions.length} questions)
                    </summary>
                    <div className="table-scroll">
                      <table className="table">
                        <thead>
                          <tr>
                            <th scope="col">Question</th>
                            <th scope="col">Correct</th>
                            <th scope="col">Incorrect</th>
                          </tr>
                        </thead>
                        <tbody>
                          {quizBody.questions.map((q, index) => (
                            <tr key={q.id}>
                              <td>
                                {index + 1}. {q.prompt.en || q.prompt.te}
                              </td>
                              <td>
                                <input
                                  className="input"
                                  type="number"
                                  min={0}
                                  aria-label={`Correct answers for question ${index + 1}`}
                                  value={questionCounts[q.id]?.correct ?? ''}
                                  onChange={(event) =>
                                    setQuestionCounts((current) => ({
                                      ...current,
                                      [q.id]: {
                                        correct: event.target.value,
                                        incorrect: current[q.id]?.incorrect ?? '',
                                      },
                                    }))
                                  }
                                />
                              </td>
                              <td>
                                <input
                                  className="input"
                                  type="number"
                                  min={0}
                                  aria-label={`Incorrect answers for question ${index + 1}`}
                                  value={questionCounts[q.id]?.incorrect ?? ''}
                                  onChange={(event) =>
                                    setQuestionCounts((current) => ({
                                      ...current,
                                      [q.id]: {
                                        correct: current[q.id]?.correct ?? '',
                                        incorrect: event.target.value,
                                      },
                                    }))
                                  }
                                />
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </details>
                ) : null}

                <TextArea
                  label="Notes"
                  value={resultNotes}
                  onChange={setResultNotes}
                  rows={2}
                />

                {resultProblems.length > 0 ? (
                  <Callout tone="warning">
                    <ul>
                      {resultProblems.map((problem, i) => (
                        <li key={i}>{problem}</li>
                      ))}
                    </ul>
                  </Callout>
                ) : null}

                <Button
                  variant="primary"
                  onClick={() => void saveResult()}
                  loading={savingResult}
                  disabled={!presentCount}
                >
                  Record result
                </Button>
              </>
            ) : null}
          </>
        )}
      </Card>

      <Card title="Carry a topic forward (optional)">
        {topics.length === 0 ? (
          <p className="text-muted">
            Add syllabus topics for this subject and you can move an unfinished one to a later
            date.
          </p>
        ) : (
          <>
            <p className="text-muted">
              The original date is kept, so the review can show what moved and why.
            </p>
            <SelectField
              label="Topic"
              value={carryTopicId}
              onChange={setCarryTopicId}
              options={topics.map((t) => ({ value: t.id, label: t.title }))}
              placeholder="Choose a topic"
            />
            <div className="row">
              <div className="grow">
                <SelectField
                  label="Why"
                  value={carryReason}
                  onChange={setCarryReason}
                  options={CARRY_REASONS.map((r) => ({ value: r.value, label: r.label }))}
                />
              </div>
              <div className="grow">
                <TextField label="Pick it up on" type="date" value={carryTo} onChange={setCarryTo} />
              </div>
            </div>
            <TextField label="Note (optional)" value={carryNote} onChange={setCarryNote} />

            <div className="row-wrap">
              <Button
                variant="primary"
                onClick={() => void saveCarryForward()}
                loading={savingCarry}
                disabled={!carryTopicId || carryTo < taughtOn}
              >
                Carry forward
              </Button>
              {carryTo < taughtOn ? (
                <Badge tone="warning">Pick a date on or after the lesson</Badge>
              ) : null}
            </div>
          </>
        )}
      </Card>

      <Button variant="ghost" onClick={() => navigate('/review')}>
        Go to the weekly review
      </Button>
    </div>
  );
}
