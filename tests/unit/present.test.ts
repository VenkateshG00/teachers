/**
 * The projector projection.
 *
 * These are the tests that keep "answers stay hidden until revealed" and
 * "teacher notes never reach a class" true. They assert on the SHAPE of the
 * payload, not on how a component renders it, because the guarantee is that the
 * data is absent — not that something is styled out of view.
 */

import { describe, it, expect } from 'vitest';
import {
  toPresentation, toPresentationQuiz, assertNoTeacherContent, PRESENTABLE_SECTIONS,
} from '../../shared/present.js';
import { emptyLessonBody, SECTION_KINDS } from '../../shared/lesson.js';
import type { LessonBody } from '../../shared/lesson.js';
import { QuizBodySchema, emptyQuizBody, startingQuizBody, blankQuizQuestion } from '../../shared/quiz.js';

function filledLesson(): LessonBody {
  const body = emptyLessonBody('both');
  for (const kind of SECTION_KINDS) {
    body.sections[kind] = {
      kind,
      body: { en: `${kind} english text`, te: `${kind} telugu text` },
      items: [{ en: `${kind} item`, te: `${kind} అంశం` }],
      diagrams: [],
      origin: 'teacher',
      revision: 0,
      generatedAt: null,
    };
  }
  return body;
}

const quiz = QuizBodySchema.parse({
  version: 1,
  language: 'en',
  instructions: { en: 'Answer all questions.', te: '' },
  questions: [
    {
      id: 'q1',
      type: 'multiple_choice',
      prompt: { en: 'What is 3 x 4?', te: '' },
      choices: [
        { id: 'a', text: { en: '7', te: '' } },
        { id: 'b', text: { en: '12', te: '' } },
      ],
      diagrams: [],
      points: 1,
      answer: {
        choiceId: 'b',
        expected: null,
        rationale: { en: 'Three groups of four is twelve.', te: '' },
        criteria: [],
      },
    },
    {
      id: 'q2',
      type: 'short_answer',
      prompt: { en: 'Write 5 + 5 + 5 as a multiplication.', te: '' },
      choices: [],
      diagrams: [],
      points: 2,
      answer: {
        choiceId: null,
        expected: { en: '3 x 5 = 15', te: '' },
        rationale: null,
        criteria: [],
      },
    },
  ],
});

describe('lesson presentation', () => {
  it('includes the sections a class should see', () => {
    const presentation = toPresentation('Multiplication', filledLesson());
    const kinds = presentation.sections.map((s) => s.kind);
    expect(kinds).toContain('explanation');
    expect(kinds).toContain('practice');
    expect(kinds).toContain('objectives');
  });

  it('EXCLUDES teacher notes and assessment guidance', () => {
    const presentation = toPresentation('Multiplication', filledLesson());
    const kinds = presentation.sections.map((s) => s.kind);
    expect(kinds).not.toContain('teacher_notes');
    expect(kinds).not.toContain('assessment');
  });

  it('carries no teacher text anywhere in the payload', () => {
    const presentation = toPresentation('Multiplication', filledLesson());
    const serialised = JSON.stringify(presentation);
    expect(serialised).not.toContain('teacher_notes english text');
    expect(serialised).not.toContain('assessment english text');
  });

  it('derives the presentable set from the section specs, not a hand-written list', () => {
    // If someone marks a new section teacherOnly, it drops out here automatically.
    expect(PRESENTABLE_SECTIONS).not.toContain('teacher_notes');
    expect(PRESENTABLE_SECTIONS).not.toContain('assessment');
    expect(PRESENTABLE_SECTIONS.length).toBe(SECTION_KINDS.length - 2);
  });

  it('drops empty sections so the teacher does not page past blank slides', () => {
    const body = emptyLessonBody('en');
    body.sections.explanation = {
      kind: 'explanation',
      body: { en: 'Only this one has content.', te: '' },
      items: [], diagrams: [], origin: 'teacher', revision: 0, generatedAt: null,
    };
    const presentation = toPresentation('Sparse', body);
    expect(presentation.sections).toHaveLength(1);
  });
});

describe('quiz presentation', () => {
  it('contains the questions and choices', () => {
    const presentation = toPresentationQuiz(quiz);
    expect(presentation.questions).toHaveLength(2);
    expect(presentation.questions[0]?.choices).toHaveLength(2);
  });

  it('contains NO answer field on any question', () => {
    const presentation = toPresentationQuiz(quiz);
    for (const question of presentation.questions) {
      expect('answer' in question).toBe(false);
    }
  });

  it('leaks neither the correct choice nor the rationale nor the expected answer', () => {
    const serialised = JSON.stringify(toPresentationQuiz(quiz));
    expect(serialised).not.toContain('Three groups of four is twelve');
    expect(serialised).not.toContain('3 x 5 = 15');
    // The correct choice id must not appear as an answer marker. The choice
    // labelled "b" is still present as a CHOICE, which is correct — what must
    // not be present is any indication that b is the right one.
    expect(serialised).not.toContain('"choiceId"');
  });

  it('still says WHETHER an answer exists, so the Reveal control can be shown', () => {
    const presentation = toPresentationQuiz(quiz);
    expect(presentation.questions.every((q) => q.hasAnswer)).toBe(true);
  });

  it('reports no answer when a question genuinely has none', () => {
    const unanswered = QuizBodySchema.parse({
      version: 1, language: 'en', instructions: { en: '', te: '' },
      questions: [
        {
          id: 'q1', type: 'oral', prompt: { en: 'Discuss.', te: '' },
          choices: [], diagrams: [], points: 1,
        },
      ],
    });
    expect(toPresentationQuiz(unanswered).questions[0]?.hasAnswer).toBe(false);
  });
});

describe('the runtime guard', () => {
  it('passes a clean presentation payload', () => {
    expect(() => assertNoTeacherContent(toPresentation('Clean', filledLesson()))).not.toThrow();
    expect(() => assertNoTeacherContent(toPresentationQuiz(quiz))).not.toThrow();
  });

  it('throws if a teacher-only key is ever reintroduced', () => {
    // Simulates a future refactor that widens the payload by mistake.
    const leaky = { sections: [{ kind: 'practice', answer: { choiceId: 'b' } }] };
    expect(() => assertNoTeacherContent(leaky)).toThrow(/teacher-only key/);
  });

  it('finds a leak nested deep in the payload', () => {
    const leaky = { a: { b: { c: [{ d: { rationale: 'because' } }] } } };
    expect(() => assertNoTeacherContent(leaky)).toThrow(/rationale/);
  });

  it('does not loop forever on a circular object', () => {
    const circular: Record<string, unknown> = { name: 'fine' };
    circular.self = circular;
    expect(() => assertNoTeacherContent(circular)).not.toThrow();
  });
});

describe('a quiz body a teacher can be handed', () => {
  /*
   * `emptyQuizBody()` returns `questions: []` and `QuizBodySchema` requires
   * `.min(1)` -- so the function named "empty quiz body" produces a body the
   * API refuses with `validation_failed`. It is a fine starting point for code
   * that then fills questions in, and a loaded gun for anything that POSTs it.
   *
   * Two separate callers discovered that the hard way: "Write the quiz myself"
   * in the Assistant, which creates a quiz from nothing, and the quiz editor's
   * "Add question". Both now use the shared helpers, and these tests exist so
   * the next person reads a failing assertion instead of a 400.
   */
  it('startingQuizBody is accepted by the schema; emptyQuizBody is not', () => {
    expect(QuizBodySchema.safeParse(startingQuizBody('en')).success).toBe(true);
    expect(QuizBodySchema.safeParse(emptyQuizBody('en')).success).toBe(false);
  });

  it('numbers a blank question so it cannot collide with an existing one', () => {
    /*
     * Not cosmetic: `quiz_question_results` stores question ids, so a reused id
     * re-attributes a pupil's recorded result to a different question.
     */
    const first = blankQuizQuestion();
    expect(first.id).toBe('q1');
    expect(blankQuizQuestion([first]).id).toBe('q2');
    // A gap, as happens after a deletion: the new id must avoid what is in use.
    expect(blankQuizQuestion([{ ...first, id: 'q2' }]).id).not.toBe('q2');
  });

  it('starts on the question type the editor shows, so the form is familiar', () => {
    const question = blankQuizQuestion();
    expect(question.type).toBe('multiple_choice');
    expect(question.choices).toHaveLength(2);
    expect(question.points).toBe(1);
  });
});
