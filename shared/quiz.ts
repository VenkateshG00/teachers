/**
 * Quizzes.
 *
 * Two rules shape this file, both from the brief:
 *  - "Keep answer keys out of student-facing views and printed student worksheets."
 *  - Results are class-level. No student identity is modelled anywhere, deliberately
 *    (see docs/REFERENCES.md §5 on why Frappe's per-student model was declined).
 *
 * The answer key lives in `QuizQuestion.answer`. `shared/present.ts` strips it for
 * Class Mode and the student print view; the teacher reveals it through a separate
 * client action that reads the full question from the teacher-side payload.
 */

import { z } from 'zod';
import { LIMITS, LANGUAGES } from './constants.js';
import { BilingualTextSchema } from './lesson.js';
import { DiagramSchema } from './diagram.js';

export const QUESTION_TYPES = ['multiple_choice', 'short_answer', 'oral', 'rubric'] as const;
export type QuestionType = (typeof QUESTION_TYPES)[number];

export const QUESTION_TYPE_LABELS: Record<QuestionType, string> = {
  multiple_choice: 'Multiple choice',
  short_answer: 'Short answer',
  oral: 'Oral question',
  rubric: 'Teacher-scored rubric',
};

const ChoiceSchema = z
  .object({
    id: z.string().min(1).max(8),
    text: BilingualTextSchema,
  })
  .strict();

const RubricCriterionSchema = z
  .object({
    criterion: BilingualTextSchema,
    maxPoints: z.number().int().min(1).max(20),
  })
  .strict();

/**
 * The answer key. Always optional in the type system so that a projection which
 * removes it is still a valid QuizQuestion — the compiler then cannot let a
 * student-facing view accidentally depend on the key being present.
 */
export const QuizAnswerSchema = z
  .object({
    /** For multiple_choice: the id of the correct choice. */
    choiceId: z.string().max(8).nullable().default(null),
    /** For short_answer / oral: the expected answer or an acceptable range of answers. */
    expected: BilingualTextSchema.nullable().default(null),
    /** Why this is the answer. Shown on reveal, never before. */
    rationale: BilingualTextSchema.nullable().default(null),
    /** For rubric: how to award marks. */
    criteria: z.array(RubricCriterionSchema).max(8).default([]),
  })
  .strict();
export type QuizAnswer = z.infer<typeof QuizAnswerSchema>;

export const QuizQuestionSchema = z
  .object({
    id: z.string().min(1).max(64),
    type: z.enum(QUESTION_TYPES),
    prompt: BilingualTextSchema,
    choices: z.array(ChoiceSchema).max(6).default([]),
    diagrams: z.array(DiagramSchema).max(2).default([]),
    points: z.number().int().min(1).max(20).default(1),
    /** Absent in any student-facing projection. See toPresentation(). */
    answer: QuizAnswerSchema.optional(),
  })
  .strict();
export type QuizQuestion = z.infer<typeof QuizQuestionSchema>;

export const QuizBodySchema = z
  .object({
    version: z.literal(1),
    language: z.enum(LANGUAGES),
    instructions: BilingualTextSchema.default({ en: '', te: '' }),
    questions: z.array(QuizQuestionSchema).min(1).max(LIMITS.quizQuestions),
  })
  .strict();
export type QuizBody = z.infer<typeof QuizBodySchema>;

export function emptyQuizBody(language: QuizBody['language'] = 'en'): QuizBody {
  return {
    version: 1,
    language,
    instructions: { en: '', te: '' },
    questions: [],
  };
}

/**
 * A blank question, numbered so it does not collide with an existing one.
 *
 * ONE definition, because there were three. `QuizEditor`'s private
 * `newQuestion`, a copy in `Assistant` written when "Write the quiz myself" was
 * fixed, and the shape implied by the schema -- and `quiz_question_results`
 * stores question ids, so the numbering rule is not cosmetic: an id that is
 * reused or renumbered re-attributes a pupil's result to a different question.
 */
export function blankQuizQuestion(existing: readonly QuizQuestion[] = []): QuizQuestion {
  const used = new Set(existing.map((q) => q.id));
  let n = existing.length + 1;
  while (used.has(`q${n}`)) n += 1;
  return {
    id: `q${n}`,
    type: 'multiple_choice',
    prompt: { en: '', te: '' },
    choices: [
      { id: 'a', text: { en: '', te: '' } },
      { id: 'b', text: { en: '', te: '' } },
    ],
    diagrams: [],
    points: 1,
    answer: { choiceId: null, expected: null, rationale: null, criteria: [] },
  };
}

/**
 * A quiz body a teacher can actually be handed, and that the API will accept.
 *
 * THE TRAP THIS CLOSES. `emptyQuizBody()` returns `questions: []`, but
 * `QuizBodySchema` requires `.min(1)` -- so the function named "empty quiz
 * body" produces a body the server refuses with `validation_failed`. It is fine
 * as a starting point for code that then fills questions in, and a loaded gun
 * for anything that POSTs it. Two callers have now had to discover that
 * separately; this is the one to reach for when creating a quiz.
 */
export function startingQuizBody(language: QuizBody['language'] = 'en'): QuizBody {
  return { ...emptyQuizBody(language), questions: [blankQuizQuestion()] };
}

export function totalPoints(body: QuizBody): number {
  return body.questions.reduce((sum, q) => sum + q.points, 0);
}

/**
 * Structural problems a teacher must fix before approving a quiz.
 * Returned to the UI as a list rather than thrown, so a draft with one bad
 * question is still editable instead of being rejected wholesale.
 */
export function validateQuizForApproval(body: QuizBody): string[] {
  const problems: string[] = [];
  const seen = new Set<string>();

  body.questions.forEach((q, index) => {
    const where = `Question ${index + 1}`;
    if (seen.has(q.id)) problems.push(`${where}: duplicate question id "${q.id}".`);
    seen.add(q.id);

    if (!q.prompt.en.trim() && !q.prompt.te.trim()) {
      problems.push(`${where}: the prompt is empty.`);
    }

    if (q.type === 'multiple_choice') {
      if (q.choices.length < 2) {
        problems.push(`${where}: a multiple-choice question needs at least two choices.`);
      }
      const ids = new Set(q.choices.map((c) => c.id));
      if (ids.size !== q.choices.length) {
        problems.push(`${where}: two choices share the same id.`);
      }
      const correct = q.answer?.choiceId;
      if (!correct) {
        problems.push(`${where}: no correct choice is marked.`);
      } else if (!ids.has(correct)) {
        problems.push(`${where}: the marked answer "${correct}" is not one of the choices.`);
      }
    }

    if (q.type === 'rubric' && (q.answer?.criteria.length ?? 0) === 0) {
      problems.push(`${where}: a rubric question needs at least one scoring criterion.`);
    }

    if (
      (q.type === 'short_answer' || q.type === 'oral') &&
      !q.answer?.expected?.en.trim() &&
      !q.answer?.expected?.te.trim()
    ) {
      problems.push(`${where}: add the expected answer or scoring guidance.`);
    }
  });

  return problems;
}

/**
 * Class-level result. The denominators are stored explicitly rather than derived,
 * because the brief requires reports to "show denominators and make missing data
 * clear" — a later edit to the quiz must not silently restate an old result.
 */
export const QuizResultSchema = z
  .object({
    presentCount: z.number().int().min(0).max(500),
    averagePercent: z.number().min(0).max(100).nullable().default(null),
    /** Optional per-question aggregates. No student identity. */
    questionCounts: z
      .array(
        z
          .object({
            questionId: z.string().min(1).max(64),
            correctCount: z.number().int().min(0).max(500),
            incorrectCount: z.number().int().min(0).max(500),
          })
          .strict(),
      )
      .max(LIMITS.quizQuestions)
      .default([]),
    notes: z.string().max(LIMITS.noteChars).default(''),
  })
  .strict();
export type QuizResult = z.infer<typeof QuizResultSchema>;

/** Validates aggregates against the roll count so a report cannot show 30/25. */
export function validateQuizResult(result: QuizResult, body: QuizBody): string[] {
  const problems: string[] = [];
  const ids = new Set(body.questions.map((q) => q.id));

  for (const count of result.questionCounts) {
    if (!ids.has(count.questionId)) {
      problems.push(`Result refers to question "${count.questionId}", which is not in this quiz.`);
      continue;
    }
    const answered = count.correctCount + count.incorrectCount;
    if (answered > result.presentCount) {
      problems.push(
        `Question "${count.questionId}" has ${answered} answers but only ${result.presentCount} pupils were present.`,
      );
    }
  }
  return problems;
}
