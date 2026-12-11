/**
 * Class Mode — the projector view.
 *
 * What it renders is the PRESENTATION payload: the object `shared/present.ts`
 * builds from an allowlist, which contains no teacher notes, no assessment
 * guidance and no quiz answers. Nothing on this screen is hidden with CSS; the
 * content simply is not present.
 *
 * The answer reveal is a separate fetch the teacher initiates — `/answers` for a
 * quiz that came from the server, the separately stored `quiz_answers` record for
 * one that came from the device. Until they press it,
 * the answer has not been loaded into this component at all.
 *
 * Offline: if the device is offline, or the network fails, it falls back to the
 * IndexedDB copy saved by "Save for offline", so a downloaded lesson opens in
 * airplane mode and keeps working after the app is reopened. When the server can
 * be reached it is asked first, so a lesson or quiz withdrawn since the download
 * is not projected. Once something is on screen, losing the connection leaves it
 * there.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { api } from '../lib/api.js';
import { Maths } from '../components/Maths.js';
import { useAppState, useMe } from '../lib/app-state.js';
import { useNavigate } from '../lib/router.js';
import { Badge, Button, Callout, Loading } from '../components/ui.js';
import { DiagramView } from '../components/Diagram.js';
import { findAnswers, findClassQuiz, loadClassLesson } from './class-mode-sources.js';
import { syncDownload } from './Downloads-sync.js';
import type { ClassQuiz, Get } from './class-mode-sources.js';
import type { PresentationLesson, PresentationQuestion } from '../../shared/present.js';
import type { QuizAnswer } from '../../shared/quiz.js';
import { pickText } from '../lib/format.js';
import type { Language } from '../../shared/constants.js';

/** A short timeout: a class is waiting, and the device copy is the fallback. */
const quickGet: Get = <T,>(path: string): Promise<T> => api.get<T>(path, { timeoutMs: 6000 });

type Stage =
  | { kind: 'section'; index: number }
  | { kind: 'question'; index: number };

export function ClassModeScreen({ lessonId }: { lessonId: string }): ReactNode {
  const { online } = useAppState();
  const me = useMe();
  const navigate = useNavigate();

  const [lesson, setLesson] = useState<PresentationLesson | null>(null);
  const [quizNotice, setQuizNotice] = useState<string | null>(null);
  const [quiz, setQuiz] = useState<ClassQuiz | null>(null);
  const [stage, setStage] = useState<Stage>({ kind: 'section', index: 0 });
  const [revealed, setRevealed] = useState<Record<string, QuizAnswer | null>>({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [fromCache, setFromCache] = useState(false);
  const [language, setLanguage] = useState<Language>('both');

  // The lesson id on screen, and which load is the latest.
  const shownRef = useRef<string | null>(null);
  const loadRef = useRef(0);

  const load = useCallback(async (): Promise<void> => {
    const attempt = (loadRef.current += 1);
    const onScreen = (): boolean => shownRef.current === lessonId;
    // A spinner only when there is nothing to keep showing.
    if (!onScreen()) {
      setLoading(true);
      setError(null);
    }

    const found = await loadClassLesson({
      get: quickGet,
      online,
      userId: me.user.id,
      lessonId,
      onScreen,
    });
    // A newer attempt has started, so this answer is out of date.
    if (attempt !== loadRef.current) return;

    if (found.kind === 'lesson') {
      // The teacher's own language choice survives a refetch.
      if (!onScreen()) setLanguage(found.lesson.language);
      shownRef.current = lessonId;
      setLesson(found.lesson);
      setFromCache(found.source === 'device');
      setError(null);
      /*
       * While there is signal, bring any downloaded copy up to date, so that a
       * quiz since withdrawn is gone before the connection drops. Not awaited:
       * the lesson on screen does not depend on it.
       */
      if (found.source === 'server') {
        void syncDownload(quickGet, me.user.id, lessonId).catch(() => null);
      }
    } else if (found.kind === 'error') {
      shownRef.current = null;
      setError(found.message);
    }
    setLoading(false);
  }, [lessonId, me.user.id, online]);

  useEffect(() => {
    void load();
  }, [load]);

  const sections = lesson?.sections ?? [];
  const questions = quiz?.presentation.questions ?? [];
  const sectionCount = sections.length;
  const questionCount = questions.length;

  // Declared before the keyboard effect that uses them, and memoised on the two
  // counts they actually depend on, so the listener is rebound only when the
  // number of stages changes rather than on every render.
  const goNext = useCallback((): void => {
    setStage((current) => {
      if (current.kind === 'section') {
        if (current.index + 1 < sectionCount) return { kind: 'section', index: current.index + 1 };
        if (questionCount > 0) return { kind: 'question', index: 0 };
        return current;
      }
      if (current.index + 1 < questionCount) return { kind: 'question', index: current.index + 1 };
      return current;
    });
  }, [sectionCount, questionCount]);

  const goPrevious = useCallback((): void => {
    setStage((current) => {
      if (current.kind === 'question') {
        if (current.index === 0) {
          return sectionCount > 0 ? { kind: 'section', index: sectionCount - 1 } : current;
        }
        return { kind: 'question', index: current.index - 1 };
      }
      if (current.index === 0) return current;
      return { kind: 'section', index: current.index - 1 };
    });
  }, [sectionCount]);

  /** Keyboard control, so a teacher can use a presenter remote. */
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'ArrowRight' || event.key === 'PageDown' || event.key === ' ') {
        event.preventDefault();
        goNext();
      } else if (event.key === 'ArrowLeft' || event.key === 'PageUp') {
        event.preventDefault();
        goPrevious();
      } else if (event.key === 'Escape') {
        navigate(`/lessons/${lessonId}`);
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [goNext, goPrevious, navigate, lessonId]);

  const loadQuiz = async (): Promise<void> => {
    setQuizNotice(null);
    /*
     * The server first, whenever it can be reached; the device copy only when it
     * cannot. See class-mode-sources.ts.
     */
    const found = await findClassQuiz({ get: quickGet, online, userId: me.user.id, lessonId });
    if (found.kind === 'quiz') {
      setQuiz(found.quiz);
      setStage({ kind: 'question', index: 0 });
      return;
    }
    /*
     * Said, not swallowed. This once returned silently, so a teacher pressing
     * "Add quiz" in front of a class saw the app do literally nothing. And a
     * draft, no quiz at all and a failed request need different remedies.
     */
    setQuizNotice(
      {
        not_approved: 'The quiz for this lesson is not approved. Approve it in Quizzes first.',
        none: 'No quiz is attached to this lesson yet. Make one from the lesson editor.',
        unreachable: 'No signal, and no quiz is saved on this phone for this lesson.',
        refused: 'Could not load the quiz just now. Press "Add quiz" again.',
      }[found.kind],
    );
  };

  /**
   * Reveal. This is the ONLY path by which an answer enters this component, and
   * it runs when the teacher presses the button — never on load.
   */
  const reveal = async (question: PresentationQuestion): Promise<void> => {
    if (!quiz) return;
    if (question.id in revealed) return;

    // Clear any previous notice, so a message about the last question is never
    // left on the projector next to a fresh one.
    setQuizNotice(null);

    const answers = await findAnswers({ get: quickGet, online, userId: me.user.id, quiz });
    if (answers) {
      const match = answers.find((a) => a.id === question.id);
      setRevealed((current) => ({ ...current, [question.id]: match?.answer ?? null }));
      return;
    }

    /*
     * Deliberately NOT recorded as revealed: storing a null here would make the
     * failure permanent, and the teacher could not retry. But silence reads as a
     * broken app in front of a class, so say it once, calmly and briefly.
     */
    setQuizNotice(
      online
        ? 'Could not fetch the answer just now. Press "Reveal answer" again.'
        : 'The answer for this question is not saved on this phone. It will show as soon as there is signal.',
    );
  };

  if (loading) {
    return (
      <div className="class-mode">
        <div className="class-mode-stage">
          <Loading label="Opening lesson" />
        </div>
      </div>
    );
  }

  if (error || !lesson) {
    return (
      <div className="class-mode">
        <div className="class-mode-stage">
          <div className="class-mode-content stack">
            <Callout tone="danger">{error ?? 'Lesson unavailable.'}</Callout>
            {/*
              Downloads is the only destination that is guaranteed to render
              with no signal -- it reads IndexedDB and makes no request -- so
              offline it leads, and "Back to Today" (which needs the network)
              follows. Previously Today was the sole action, which meant the
              one error a teacher hits mid-class offered only a button that
              could not work.
            */}
            <div className="row-wrap">
              <Button
                variant={online ? 'ghost' : 'primary'}
                onClick={() => navigate('/downloads')}
              >
                See what is downloaded
              </Button>
              <Button variant={online ? 'primary' : 'ghost'} onClick={() => navigate('/')}>
                Back to Today
              </Button>
            </div>
          </div>
        </div>
      </div>
    );
  }

  const totalStages = sections.length + questions.length;
  const currentIndex = stage.kind === 'section' ? stage.index : sections.length + stage.index;

  return (
    <div className="class-mode">
      <div className="class-mode-stage">
        <div className="class-mode-content">
          {stage.kind === 'section' ? (
            <SectionStage section={sections[stage.index]} language={language} title={lesson.title} />
          ) : (
            <QuestionStage
              question={questions[stage.index]}
              language={language}
              revealedAnswer={
                questions[stage.index] ? revealed[questions[stage.index]!.id] : undefined
              }
              isRevealed={questions[stage.index] ? questions[stage.index]!.id in revealed : false}
              onReveal={() => {
                const question = questions[stage.index];
                if (question) void reveal(question);
              }}
            />
          )}
        </div>
      </div>

      <div className="class-mode-bar no-print">
        <div className="row-wrap">
          <Button onClick={() => navigate(`/lessons/${lessonId}`)} aria-label="Leave Class Mode">
            Exit
          </Button>
          {/* The moment the lesson ends is when a teacher will actually record
              how it went, so the link belongs here rather than only in a menu. */}
          {/*
            Carries the lesson. `AfterClass` has always READ `?class=` and
            `?topic=` and nothing ever SENT them, so a teacher who had just
            finished teaching re-picked the class and the topic from scratch --
            and the class defaulted to the FIRST in her list, which made
            "logged class 7's lesson against class 3" the likeliest data-entry
            error in the product. One query parameter, and the screen knows
            which lesson it is recording.
          */}
          <Button variant="ghost" onClick={() => navigate(`/after-class?lesson=${lessonId}`)}>
            Record how it went
          </Button>
          {fromCache ? <Badge tone="info">Offline copy</Badge> : null}
          {!quiz && questions.length === 0 ? (
            <Button variant="ghost" onClick={() => void loadQuiz()}>
              Add quiz
            </Button>
          ) : null}
          {quizNotice ? <span className="text-sm text-muted">{quizNotice}</span> : null}
          <Button
            variant="ghost"
            size="sm"
            onClick={() =>
              setLanguage((current) => (current === 'both' ? 'en' : current === 'en' ? 'te' : 'both'))
            }
          >
            {language === 'both' ? 'Both' : language === 'en' ? 'English' : 'తెలుగు'}
          </Button>
        </div>

        <span className="class-mode-progress">
          {totalStages > 0 ? `${currentIndex + 1} / ${totalStages}` : 'Nothing to show'}
        </span>

        <div className="row">
          <Button onClick={goPrevious} disabled={currentIndex === 0} aria-label="Previous">
            ‹ Back
          </Button>
          <Button
            variant="primary"
            onClick={goNext}
            disabled={currentIndex >= totalStages - 1}
            aria-label="Next"
          >
            Next ›
          </Button>
        </div>
      </div>
    </div>
  );
}

function SectionStage({
  section,
  language,
  title,
}: {
  section: PresentationLesson['sections'][number] | undefined;
  language: Language;
  title: string;
}): ReactNode {
  if (!section) {
    return (
      <>
        <h1 className="class-mode-heading">{title}</h1>
        <p className="class-mode-body text-muted">This lesson has no content to present yet.</p>
      </>
    );
  }

  const showEnglish = language === 'en' || language === 'both';
  const showTelugu = language === 'te' || language === 'both';

  return (
    <>
      <h1 className="class-mode-heading">{section.label}</h1>

      {showEnglish && section.body.en ? (
        <p className="class-mode-body" lang="en">
          {/* Maths notation is typeset; everything else is plain React text.
              Telugu deliberately does NOT go through this — the script is
              shaped by the browser and KaTeX would mangle it. */}
          <Maths text={section.body.en} />
        </p>
      ) : null}
      {showTelugu && section.body.te ? (
        <p className="class-mode-body" lang="te">
          {section.body.te}
        </p>
      ) : null}

      {section.items.length > 0 ? (
        <ul className="class-mode-list">
          {section.items.map((item, index) => (
            <li key={index}>
              {showEnglish && item.en ? (
                <span lang="en">
                  <Maths text={item.en} />
                </span>
              ) : null}
              {showEnglish && item.en && showTelugu && item.te ? <br /> : null}
              {showTelugu && item.te ? <span lang="te">{item.te}</span> : null}
            </li>
          ))}
        </ul>
      ) : null}

      {section.diagrams.map((diagram, index) => (
        <DiagramView key={index} diagram={diagram} />
      ))}
    </>
  );
}

function QuestionStage({
  question,
  language,
  revealedAnswer,
  isRevealed,
  onReveal,
}: {
  question: PresentationQuestion | undefined;
  language: Language;
  revealedAnswer: QuizAnswer | null | undefined;
  isRevealed: boolean;
  onReveal: () => void;
}): ReactNode {
  if (!question) return null;

  const showEnglish = language === 'en' || language === 'both';
  const showTelugu = language === 'te' || language === 'both';

  return (
    <>
      <h1 className="class-mode-heading">Question {question.index + 1}</h1>

      {showEnglish && question.prompt.en ? (
        <p className="class-mode-body" lang="en">
          {question.prompt.en}
        </p>
      ) : null}
      {showTelugu && question.prompt.te ? (
        <p className="class-mode-body" lang="te">
          {question.prompt.te}
        </p>
      ) : null}

      {question.diagrams.map((diagram, index) => (
        <DiagramView key={index} diagram={diagram} />
      ))}

      {question.choices.length > 0 ? (
        <ol className="class-mode-list" type="A">
          {question.choices.map((choice) => (
            <li key={choice.id}>{pickText(choice.text, language)}</li>
          ))}
        </ol>
      ) : null}

      {/* The answer is fetched only when this is pressed. */}
      {question.hasAnswer && !isRevealed ? (
        <Button variant="primary" size="lg" onClick={onReveal} className="no-print">
          Reveal answer
        </Button>
      ) : null}

      {isRevealed ? (
        <div className="answer-reveal">
          {revealedAnswer ? (
            <>
              {revealedAnswer.choiceId ? (
                <p>
                  <strong>Answer:</strong>{' '}
                  {question.choices.find((c) => c.id === revealedAnswer.choiceId)
                    ? pickText(
                        question.choices.find((c) => c.id === revealedAnswer.choiceId)!.text,
                        language,
                      )
                    : revealedAnswer.choiceId}
                </p>
              ) : null}
              {revealedAnswer.expected && (revealedAnswer.expected.en || revealedAnswer.expected.te) ? (
                <p>
                  <strong>Expected:</strong> {pickText(revealedAnswer.expected, language)}
                </p>
              ) : null}
              {revealedAnswer.rationale &&
              (revealedAnswer.rationale.en || revealedAnswer.rationale.te) ? (
                <p>{pickText(revealedAnswer.rationale, language)}</p>
              ) : null}
            </>
          ) : (
            <p>The answer is not available on this device.</p>
          )}
        </div>
      ) : null}
    </>
  );
}
