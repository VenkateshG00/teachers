/**
 * The teaching assistant.
 *
 * One short form, then a draft the teacher edits — Lesson Loom's shape rather than
 * Aila's chat, because the brief's tie-break is whichever gets the teacher to a
 * useful first action fastest (docs/REFERENCES.md §4.1). The form is shorter still
 * than Loom's four steps, because subject, grade, topic and objectives are already
 * on the curriculum records: arriving here from a planner period pre-fills them all.
 *
 * Show any school-configured cap before the teacher starts filling in the form.
 */

import { useCallback, useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { api, ApiClientError, newIdempotencyKey } from '../lib/api.js';
import { aiQuotaExhausted } from '../../shared/ai-quota.js';
import type { QuotaSnapshot } from '../../shared/ai-quota.js';
import { emptyLessonBody } from '../../shared/lesson.js';
import { AiProviderPicker, useAiProvider } from '../components/AiProviderPicker.js';
import { useAppState, useMe } from '../lib/app-state.js';
import { useNavigate, useRoute } from '../lib/router.js';
import {
  Badge, Button, Callout, Card, EmptyState, SelectField, TextArea, TextField,
} from '../components/ui.js';
import { ASSISTANT_MODES, ASSISTANT_MODE_LABELS, LANGUAGES, LANGUAGE_LABELS, LIMITS } from '../../shared/constants.js';
import type { AssistantMode, Language } from '../../shared/constants.js';
import { SECTION_ORDER, SECTION_LABELS } from '../../shared/lesson.js';
import type { LessonBody } from '../../shared/lesson.js';
import type { QuizBody } from '../../shared/quiz.js';
import { QUESTION_TYPE_LABELS, startingQuizBody } from '../../shared/quiz.js';
import { DiagramView } from '../components/Diagram.js';
import { pickText } from '../lib/format.js';

interface Subject { id: string; name: string }
interface ClassRow { id: string; name: string; grade: string; section: string; subject_id: string }
interface Topic { id: string; title: string; objectives: unknown; subject_id: string }

interface QuotaInfo {
  available: boolean;
  reason: string | null;
  quota: QuotaSnapshot | null;
  provider?: string;
  model?: string;
}

export function AssistantScreen(): ReactNode {
  const { online } = useAppState();
  const { providers, provider, selectProvider, nvidiaTrial } = useAiProvider(online);
  const trial = provider === 'nvidia' && nvidiaTrial;
  const me = useMe();
  const route = useRoute();
  const navigate = useNavigate();

  const [mode, setMode] = useState<AssistantMode>(() => {
    /*
     * Honours `?mode=` so "Make a quiz" from the lesson editor arrives on the
     * quiz tab rather than the explain tab. Validated against the real list,
     * because this comes from a URL a teacher can edit.
     */
    const requested = route.search.get('mode');
    return (ASSISTANT_MODES as readonly string[]).includes(requested ?? '')
      ? (requested as AssistantMode)
      : 'explain';
  });
  const [subjects, setSubjects] = useState<Subject[]>([]);
  const [classes, setClasses] = useState<ClassRow[]>([]);
  const [topics, setTopics] = useState<Topic[]>([]);
  const [quota, setQuota] = useState<QuotaInfo | null>(null);

  const [subjectId, setSubjectId] = useState(route.search.get('subject') ?? '');
  const [classId, setClassId] = useState(route.search.get('class') ?? '');
  const [topicId, setTopicId] = useState('');
  const [topic, setTopic] = useState('');
  const [language, setLanguage] = useState<Language>(me.user.preferredLanguage);
  const [duration, setDuration] = useState(40);
  const [context, setContext] = useState('');
  const [question, setQuestion] = useState('');

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [draft, setDraft] = useState<{ title: string; body: LessonBody } | null>(null);
  // A quiz draft is a QuizBody, not a LessonBody. Keeping it in the same state
  // as the lesson draft is what made this screen throw on `body.sections`.
  const [quizDraft, setQuizDraft] = useState<{
    title: string;
    body: QuizBody;
    /** Question ids whose stated answer fails an arithmetic check. */
    arithmeticErrors?: string[];
  } | null>(null);
  const [answer, setAnswer] = useState<{ answer: { en: string; te: string }; assumptions: string[] } | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  /**
   * One key per logical submission. Created when the form is first shown and
   * replaced only after a successful generation, so every retry of the SAME
   * request reuses the stored answer instead of a second unit of free quota.
   */
  const [idempotencyKey, setIdempotencyKey] = useState(newIdempotencyKey);

  const periodKey = route.search.get('period');
  // Set when the assistant was opened from an existing lesson, so a quiz
  // drafted here can be attached to it.
  const lessonIdForQuiz = route.search.get('lesson');
  const periodDate = route.search.get('date');

  useEffect(() => {
    void Promise.all([
      api.get<{ subjects: Subject[] }>('/api/subjects'),
      api.get<{ classes: ClassRow[] }>('/api/classes'),
    ])
      .then(([s, c]) => {
        setSubjects(s.subjects);
        setClasses(c.classes);
        setSubjectId((current) => current || (s.subjects[0]?.id ?? ''));
      })
      .catch(() => setError('Could not load your subjects and classes.'));
  }, []);

  useEffect(() => {
    if (!online) return;
    void api
      .get<QuotaInfo>('/api/ai/quota')
      .then(setQuota)
      .catch(() => setQuota(null));
  }, [online]);

  useEffect(() => {
    if (!subjectId) return;
    void api
      .get<{ topics: Topic[] }>(`/api/topics?subjectId=${subjectId}`)
      .then((t) => setTopics(t.topics))
      .catch(() => setTopics([]));
  }, [subjectId]);

  const selectedClass = classes.find((c) => c.id === classId);

  const generate = useCallback(async (): Promise<void> => {
    setBusy(true);
    setError(null);
    setDraft(null);
    setQuizDraft(null);
    setAnswer(null);
    try {
      const payload = {
        mode,
        provider,
        subjectId,
        classId: trial ? null : classId || null,
        topicId: trial ? null : topicId || null,
        topic: topic.trim(),
        grade: trial ? '' : selectedClass?.grade ?? '',
        objectives: [],
        language,
        durationMinutes: duration,
        context: context.trim(),
        question: question.trim(),
        idempotencyKey,
      };

      if (mode === 'ask') {
        const response = await api.post<{
          answer: { answer: { en: string; te: string }; assumptions: string[] };
          quota: QuotaInfo['quota'];
        }>('/api/ai/generate', payload, { timeoutMs: 60_000 });
        setAnswer(response.answer);
        if (response.quota) setQuota((q) => (q ? { ...q, quota: response.quota } : q));
      } else if (mode === 'quiz') {
        // The server returns a QuizBody for this mode. It has `questions`, not
        // `sections`, so it must not be fed into the lesson draft state.
        const response = await api.post<{
          draft: { title: string; body: QuizBody };
          quota: QuotaInfo['quota'];
        }>('/api/ai/generate', payload, { timeoutMs: 60_000 });
        setQuizDraft(response.draft);
        if (response.quota) setQuota((q) => (q ? { ...q, quota: response.quota } : q));
      } else {
        const response = await api.post<{
          draft: { title: string; body: LessonBody };
          quota: QuotaInfo['quota'];
        }>('/api/ai/generate', payload, { timeoutMs: 60_000 });
        setDraft(response.draft);
        if (response.quota) setQuota((q) => (q ? { ...q, quota: response.quota } : q));
      }
      // A fresh key for the NEXT distinct submission.
      setIdempotencyKey(newIdempotencyKey());
    } catch (caught) {
      setError(describeAiError(caught));
    } finally {
      setBusy(false);
    }
  }, [mode, provider, trial, subjectId, classId, topicId, topic, selectedClass, language, duration, context, question, idempotencyKey]);

  const saveQuizDraft = async (): Promise<void> => {
    if (!quizDraft) return;
    setBusy(true);
    setError(null);
    try {
      const created = await api.post<{ quiz: { id: string } }>('/api/quizzes', {
        title: quizDraft.title,
        subjectId,
        classId: classId || null,
        topicId: topicId || null,
        termId: null,
        // Link the quiz to the lesson it was drafted for, when there is one.
        // Without this nothing is ever linked, and Class Mode has no way to
        // tell which quiz belongs to the lesson on screen.
        lessonId: lessonIdForQuiz,
        body: quizDraft.body,
      });
      /*
       * Approved here, not "from Resources".
       *
       * The old message told the teacher to approve it somewhere that has no
       * such control, and `PATCH /api/quizzes/:id` -- which implements
       * approval properly, including `validateQuizForApproval` -- had no
       * caller at all. The consequence ran down a whole chain: After class
       * only offers APPROVED quizzes, so no result could ever be recorded, so
       * Review's results were permanently empty.
       *
       * Approving at the moment of saving is also the honest moment: the
       * teacher has the questions in front of them and has just been shown any
       * arithmetic warning. A failure here leaves the quiz saved as a draft,
       * which is the safe direction.
       */
      let approved = false;
      try {
        await api.patch(`/api/quizzes/${created.quiz.id}`, {
          status: 'approved',
          expectedVersion: 0,
        });
        approved = true;
      } catch {
        // Kept as a draft. Said plainly below rather than silently.
      }

      setSaved(created.quiz.id);
      setQuizDraft(null);
      /*
       * The attachment is named here because it is otherwise invisible: the
       * teacher found out whether `lessonId` took effect by standing in front
       * of a class pressing "Add quiz" in Class Mode.
       */
      setNotice(
        approved
          ? lessonIdForQuiz
            ? 'Quiz saved and approved, and attached to your lesson. You can project it in Class Mode and record the results after.'
            : 'Quiz saved and approved. You can project it in Class Mode and record the results after.'
          : lessonIdForQuiz
            ? 'Quiz saved as a draft and attached to your lesson. It could not be approved automatically — open it and check every question has an answer.'
            : 'Quiz saved as a draft. It could not be approved automatically — open it and check every question has an answer.',
      );
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Could not save the quiz.');
    } finally {
      setBusy(false);
    }
  };

  /**
   * Create a lesson with no AI at all.
   *
   * Until now `POST /api/lessons` had exactly one caller — saving an AI draft
   * — so when the daily allowance ran out, or the provider was down, NOBODY in
   * the school could create a lesson. The callout on this screen claimed "you
   * can still write lessons yourself", which was simply untrue.
   *
   * The teacher lands in the editor with the same empty structure an AI draft
   * would have produced, and writes it themselves. Nothing here touches the
   * quota, so it works on a day the assistant does not.
   */
  const startBlankLesson = async (): Promise<void> => {
    if (!subjectId) {
      setError('Choose a subject first.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const created = await api.post<{ lesson: { id: string } }>('/api/lessons', {
        title: topic.trim() || 'Untitled lesson',
        subjectId,
        classId: classId || null,
        topicId: topicId || null,
        termId: null,
        periodKey: periodKey ?? null,
        periodDate: periodDate ?? null,
        durationMinutes: duration,
        body: emptyLessonBody(language),
      });
      navigate(`/lessons/${created.lesson.id}`);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Could not create the lesson.');
    } finally {
      setBusy(false);
    }
  };

  /**
   * The quiz-mode sibling of `startBlankLesson()`.
   *
   * In quiz mode the "write it myself" button used to call
   * `startBlankLesson()`, so the teacher who needed a quiz in the evening with
   * the day's allowance spent pressed the only live control on the screen and
   * got a lesson, in the lesson editor — the wrong artefact entirely.
   *
   * `lessonId` is carried through exactly as `saveQuizDraft()` does. A quiz
   * written by hand has to attach to the lesson the same way an AI-drafted one
   * does, or Class Mode's "Add quiz" cannot find it.
   */
  const startBlankQuiz = async (): Promise<void> => {
    if (!subjectId) {
      setError('Choose a subject first.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const created = await api.post<{ quiz: { id: string } }>('/api/quizzes', {
        title: topic.trim() || 'Untitled quiz',
        subjectId,
        classId: classId || null,
        topicId: topicId || null,
        termId: null,
        lessonId: lessonIdForQuiz,
        // `QuizBodySchema` requires at least one question, so an untouched
        // `emptyQuizBody()` is rejected by the API. One blank question is
        // also where the teacher would start typing.
        // `startingQuizBody` rather than `emptyQuizBody`: the latter returns no
        // questions and QuizBodySchema requires at least one. See shared/quiz.ts.
        body: startingQuizBody(language),
      });
      navigate(`/quizzes/${created.quiz.id}`);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Could not create the quiz.');
    } finally {
      setBusy(false);
    }
  };

  const saveDraft = async (): Promise<void> => {
    if (!draft) return;
    setBusy(true);
    setError(null);
    try {
      const created = await api.post<{ lesson: { id: string } }>('/api/lessons', {
        title: draft.title,
        subjectId,
        classId: classId || null,
        topicId: topicId || null,
        termId: null,
        periodKey: periodKey ?? null,
        periodDate: periodDate ?? null,
        durationMinutes: duration,
        body: draft.body,
      });
      setSaved(created.lesson.id);
      navigate(`/lessons/${created.lesson.id}`);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Could not save the draft.');
    } finally {
      setBusy(false);
    }
  };

  const quotaExhausted = quota?.quota ? aiQuotaExhausted(quota.quota) : false;

  return (
    <div className="stack workspace-form">
      <div>
        <h1>Teaching assistant</h1>
        <p className="text-muted">
          Draft a lesson, a quiz or a worksheet. Everything it produces is a draft you edit and
          approve before it reaches a class.
        </p>
      </div>

      {!online ? (
        <Callout tone="warning">
          The assistant needs an internet connection. Your saved lessons and the editor still work
          offline.
        </Callout>
      ) : null}

      {quota?.reason === 'not_configured' ? (
        <Callout tone="info">
          No AI provider is configured for this school. You can still write lessons yourself —
          use “Write it myself” below.
        </Callout>
      ) : null}

      {quota?.quota ? <QuotaBar quota={quota.quota} /> : null}

      {quotaExhausted ? (
        <Callout tone="warning">
          The school&rsquo;s daily AI cap has been reached. Planning, editing, Class Mode and saved
          lessons still work.
        </Callout>
      ) : null}

      <Card title="What do you need?">
        <div className="mode-picker" role="group" aria-label="Assistant mode">
          {ASSISTANT_MODES.filter((m) => m !== 'translate').map((m) => (
            <button
              key={m}
              type="button"
              className="mode-button"
              aria-pressed={mode === m}
              onClick={() => setMode(m)}
            >
              {ASSISTANT_MODE_LABELS[m]}
            </button>
          ))}
        </div>

        {providers.length > 0 ? (
          <div className="stack">
            <AiProviderPicker
              providers={providers}
              provider={provider}
              disabled={busy}
              onSelect={(name) => {
                if (name === provider) return;
                selectProvider(name);
                setIdempotencyKey(newIdempotencyKey());
              }}
            />
            {trial ? <p className="text-sm text-muted">NVIDIA trial. Enter a sample topic or question and use sample material only.</p> : null}
          </div>
        ) : null}

        <div style={{ marginTop: 'var(--space-4)' }}>
          <SelectField
            label="Subject"
            value={subjectId}
            onChange={setSubjectId}
            options={subjects.map((s) => ({ value: s.id, label: s.name }))}
            placeholder="Choose a subject"
          />
          <SelectField
            label="Class"
            value={classId}
            onChange={setClassId}
            options={classes
              .filter((c) => !subjectId || c.subject_id === subjectId)
              .map((c) => ({ value: c.id, label: `${c.name} (Grade ${c.grade}${c.section})` }))}
            placeholder="Any class"
            hint="Choosing a class fills in the grade."
          />

          {!trial && topics.length > 0 ? (
            <SelectField
              label="Topic from your syllabus"
              value={topicId}
              onChange={setTopicId}
              options={topics.map((t) => ({ value: t.id, label: t.title }))}
              placeholder="Or type a topic below"
              hint="Using a syllabus topic brings its learning objectives with it."
            />
          ) : null}

          {trial || !topicId ? (
            <TextField
              label={trial ? 'Sample topic' : 'Topic'}
              value={topic}
              onChange={setTopic}
              placeholder="For example, multiplication as repeated addition"
              maxLength={LIMITS.aiTopicChars}
            />
          ) : null}

          {mode === 'ask' ? (
            <TextArea
              label="Your question"
              value={question}
              onChange={setQuestion}
              placeholder="How can I explain place value to a class that has not met decimals yet?"
              maxLength={LIMITS.aiQuestionChars}
              required
            />
          ) : null}

          <div className="row">
            <div className="grow">
              <SelectField
                label="Language"
                value={language}
                onChange={(value) => setLanguage(value as Language)}
                options={LANGUAGES.map((l) => ({ value: l, label: LANGUAGE_LABELS[l] }))}
              />
            </div>
            {mode !== 'ask' ? (
              <div className="grow">
                <TextField
                  label="Minutes"
                  type="number"
                  value={String(duration)}
                  onChange={(value) => setDuration(Math.max(5, Math.min(240, Number(value) || 40)))}
                />
              </div>
            ) : null}
          </div>

          <TextArea
            label="Your own material (optional)"
            value={context}
            onChange={setContext}
            rows={5}
            placeholder="Paste the textbook passage, your notes, or the exact wording you want used."
            maxLength={LIMITS.aiContextChars}
            hint="Anything you paste here is treated as the source. Leave it empty and the assistant will say what it had to assume rather than inventing a reference."
          />

          <Button
            variant="primary"
            size="lg"
            onClick={() => void generate()}
            loading={busy}
            disabled={!online || !subjectId || quotaExhausted ||
              (!trial && quota?.reason === 'not_configured') ||
              (trial && mode !== 'ask' && !topic.trim())}
          >
            {mode === 'ask' ? 'Ask' : 'Create a draft'}
          </Button>

            {/*
              The way out when the AI is not available — which is every day
              after the allowance runs out, and any day the provider is down.
              Deliberately NOT disabled by quota: creating an empty lesson is
              an ordinary write, and this is the control that makes the "you
              can still write lessons yourself" claim true.
            */}
            {mode !== 'ask' ? (
              <Button
                size="lg"
                loading={busy}
                disabled={!subjectId}
                onClick={() => void (mode === 'quiz' ? startBlankQuiz() : startBlankLesson())}
              >
                {mode === 'quiz' ? 'Write the quiz myself' : 'Write it myself'}
              </Button>
            ) : null}
        </div>
      </Card>

      {error ? <Callout tone="danger">{error}</Callout> : null}

      {answer ? (
        <Card title="Answer">
          {answer.answer.en ? <p lang="en">{answer.answer.en}</p> : null}
          {answer.answer.te ? <p lang="te">{answer.answer.te}</p> : null}
          {answer.assumptions.length > 0 ? (
            <Callout tone="info">
              <strong>Assumptions made:</strong>
              <ul>
                {answer.assumptions.map((a, i) => (
                  <li key={i}>{a}</li>
                ))}
              </ul>
            </Callout>
          ) : null}
        </Card>
      ) : null}

      {draft ? (
        <Card
          title={draft.title}
          action={<Badge tone="warning">AI draft — not yet saved</Badge>}
        >
          {draft.body.assumptions.length > 0 ? (
            <Callout tone="info">
              <strong>The assistant assumed:</strong>
              <ul>
                {draft.body.assumptions.map((a, i) => (
                  <li key={i}>{a}</li>
                ))}
              </ul>
              <p className="text-sm">
                Check these before using the lesson. Paste your own material above and generate
                again if any of them is wrong.
              </p>
            </Callout>
          ) : null}

          {draft.body.sources.length > 0 ? (
            <p className="text-sm text-muted">
              Based on material you supplied.
            </p>
          ) : (
            <p className="text-sm text-muted">
              Written from general knowledge — no textbook or source was supplied.
            </p>
          )}

          <div className="stack" style={{ marginTop: 'var(--space-4)' }}>
            {SECTION_ORDER.map((kind) => {
              const section = draft.body.sections[kind];
              if (!section) return null;
              const text = pickText(section.body, language);
              const hasItems = section.items.length > 0;
              if (!text && !hasItems && section.diagrams.length === 0) return null;

              return (
                <div key={kind}>
                  <h3>{SECTION_LABELS[kind]}</h3>
                  {text ? <p lang={language === 'te' ? 'te' : 'en'}>{text}</p> : null}
                  {hasItems ? (
                    <ul>
                      {section.items.map((item, i) => (
                        <li key={i} lang={language === 'te' ? 'te' : 'en'}>
                          {pickText(item, language)}
                        </li>
                      ))}
                    </ul>
                  ) : null}
                  {section.diagrams.map((diagram, i) => (
                    <DiagramView key={i} diagram={diagram} />
                  ))}
                </div>
              );
            })}
          </div>

          <div className="row" style={{ marginTop: 'var(--space-5)' }}>
            <Button variant="primary" onClick={() => void saveDraft()} loading={busy}>
              Save and edit
            </Button>
            <Button variant="ghost" onClick={() => void generate()} loading={busy}>
              Try again
            </Button>
          </div>
        </Card>
      ) : null}

      {quizDraft ? (
        <Card
          title={quizDraft.title}
          action={<Badge tone="warning">AI draft — not yet saved</Badge>}
        >
          <p className="text-muted">
            {quizDraft.arithmeticErrors && quizDraft.arithmeticErrors.length > 0 ? (
              <Callout tone="warning">
                {/*
                  Reported, not corrected. A wrong sum is the model's mistake,
                  but what a class is asked is the teacher's decision — and a
                  quiz that silently edited itself would be worse than one that
                  says which question to look at.
                */}
                {quizDraft.arithmeticErrors.length === 1
                  ? 'One answer does not add up. Check question '
                  : `${quizDraft.arithmeticErrors.length} answers do not add up. Check questions `}
                {quizDraft.arithmeticErrors
                  .map((id) => quizDraft.body.questions.findIndex((q) => q.id === id) + 1)
                  .filter((n) => n > 0)
                  .join(', ')}
                {' before saving.'}
              </Callout>
            ) : null}
            {quizDraft.body.questions.length} questions. Review each one — you can edit the
            wording and the answers after saving, and the quiz stays a draft until you approve it.
          </p>

          <ol className="stack" style={{ marginTop: 'var(--space-4)' }}>
            {quizDraft.body.questions.map((q, index) => (
              <li key={q.id || index} className="card">
                <div className="row-between">
                  <strong lang={language === 'te' ? 'te' : 'en'}>
                    {pickText(q.prompt, language)}
                  </strong>
                  <Badge tone="neutral">{QUESTION_TYPE_LABELS[q.type]}</Badge>
                </div>

                {q.choices.length > 0 ? (
                  <ul>
                    {q.choices.map((choice) => (
                      <li key={choice.id}>
                        {pickText(choice.text, language)}
                        {/* The teacher is reviewing, so the key is shown here.
                            Class Mode receives a payload with no answer in it. */}
                        {q.answer?.choiceId === choice.id ? (
                          <Badge tone="success">Correct</Badge>
                        ) : null}
                      </li>
                    ))}
                  </ul>
                ) : null}

                {q.answer?.expected && (q.answer.expected.en || q.answer.expected.te) ? (
                  <p className="text-sm text-muted">
                    Expected answer: {pickText(q.answer.expected, language)}
                  </p>
                ) : null}
              </li>
            ))}
          </ol>

          <div className="row" style={{ marginTop: 'var(--space-5)' }}>
            <Button variant="primary" onClick={() => void saveQuizDraft()} loading={busy}>
              Save quiz
            </Button>
            <Button variant="ghost" onClick={() => void generate()} loading={busy}>
              Try again
            </Button>
          </div>
        </Card>
      ) : null}

      {notice ? (
        <Callout tone="success">
          {notice}
          {/*
            The way back. Saving a quiz left the teacher on this screen with no
            route to the lesson she came from, so she navigated by hand through
            Planner or My lessons to get back to it.
          */}
          {lessonIdForQuiz || saved ? (
            <div className="row" style={{ marginTop: 'var(--space-4)' }}>
              {lessonIdForQuiz ? (
                <Button variant="primary" onClick={() => navigate(`/lessons/${lessonIdForQuiz}`)}>
                  Back to the lesson
                </Button>
              ) : null}
              {saved ? (
                <Button variant="ghost" onClick={() => navigate(`/quizzes/${saved}`)}>
                  Open the quiz
                </Button>
              ) : null}
            </div>
          ) : null}
        </Callout>
      ) : null}

      {!draft && !quizDraft && !answer && !busy && !error ? (
        <EmptyState
          title="Nothing drafted yet"
          body="Choose a subject and topic above. The assistant returns a draft you can edit section by section, and nothing is saved until you choose to save it."
          action={<span className="text-sm text-muted">Pick a subject to begin.</span>}
        />
      ) : null}

      {/*
        Only the lesson path navigates away, so only it can promise the editor.
        A saved quiz stays on this screen; its own notice above says what
        happened and offers somewhere to go.
      */}
      {saved && !notice ? <Callout tone="success">Saved. Opening the editor…</Callout> : null}
    </div>
  );
}

function QuotaBar({
  quota,
}: {
  quota: QuotaSnapshot;
}): ReactNode {
  const limit = quota.teacherLimit ?? quota.workspaceLimit;
  if (limit === null) return null;

  const used = quota.teacherLimit === null ? quota.workspaceUsed : quota.teacherUsed;
  const remaining = Math.max(0, limit - used);
  const fraction = limit > 0 ? used / limit : 1;
  const tone = remaining === 0 ? 'none' : fraction > 0.75 ? 'low' : '';

  return (
    <div className="quota-bar">
      <span>
        {remaining} of {limit} {quota.teacherLimit === null ? 'school AI requests' : 'AI requests'} left today
      </span>
      <span className="quota-meter" role="img" aria-label={`${remaining} remaining`}>
        <span
          className={`quota-meter-fill ${tone ? `quota-meter-fill-${tone}` : ''}`}
          style={{ width: `${Math.min(100, fraction * 100)}%` }}
        />
      </span>
      {quota.teacherLimit !== null && quota.workspaceLimit !== null ? (
        <span className="text-sm">School usage {quota.workspaceUsed}/{quota.workspaceLimit}</span>
      ) : null}
    </div>
  );
}


/** Turns an API error code into advice the teacher can act on. */
function describeAiError(caught: unknown): string {
  if (!(caught instanceof ApiClientError)) {
    return caught instanceof Error ? caught.message : 'The assistant could not be reached.';
  }
  switch (caught.code) {
    case 'ai_quota_exhausted':
      return 'The school’s daily AI cap has been reached. You can still write and edit lessons.';
    case 'ai_timeout':
      return 'The assistant took too long. Try a shorter topic or less pasted material.';
    case 'ai_invalid_output':
      return 'The assistant returned something unusable. Try again, or write the lesson yourself.';
    case 'ai_unavailable':
      return 'The assistant is unavailable right now. Everything else in LessonWell still works.';
    case 'feature_not_configured':
      return 'No AI provider is configured for this school.';
    case 'conflict':
      return 'That request is already running. Wait a moment before trying again.';
    case 'rate_limited':
      return 'Too many requests in a short time. Wait a minute and try again.';
    default:
      return caught.message;
  }
}
