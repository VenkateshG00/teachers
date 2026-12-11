/**
 * The teacher's answer key.
 *
 * Built from the owner-only `GET /api/quizzes/:id`, never from the presentation
 * payload, which has no answers and must stay that way (`shared/present.ts`).
 * Nothing here is written to the device.
 */

import { QuizBodySchema } from '../../shared/quiz.js';
import type { QuizQuestion } from '../../shared/quiz.js';
import type { BilingualText } from '../../shared/lesson.js';
import type { Language } from '../../shared/constants.js';
import type { Get } from './class-mode-sources.js';

export interface AnswerRow {
  readonly number: number;
  readonly prompt: BilingualText;
  readonly answer: BilingualText | null;
  readonly rationale: BilingualText | null;
  readonly criteria: readonly { criterion: BilingualText; maxPoints: number }[];
  readonly points: number;
}

export type AnswerKey =
  | {
      readonly kind: 'key';
      readonly title: string;
      readonly language: Language;
      readonly rows: readonly AnswerRow[];
    }
  | { readonly kind: 'error'; readonly message: string };

const hasText = (text: BilingualText | null | undefined): text is BilingualText =>
  Boolean(text && (text.en.trim() || text.te.trim()));

function correctAnswer({ answer, choices }: QuizQuestion): BilingualText | null {
  const choice = choices.find((c) => c.id === answer?.choiceId);
  if (choice) {
    const letter = `${choice.id.toUpperCase()}) `;
    return {
      en: choice.text.en && letter + choice.text.en,
      te: choice.text.te && letter + choice.text.te,
    };
  }
  return hasText(answer?.expected) ? answer.expected : null;
}

export async function loadAnswerKey(get: Get, quizId: string): Promise<AnswerKey> {
  try {
    const { quiz, shared } = await get<{
      quiz: { title: string; status: string; body: unknown };
      shared?: boolean;
    }>(`/api/quizzes/${quizId}`);
    if (shared) {
      return { kind: 'error', message: 'Only the teacher who wrote this quiz has its answer key.' };
    }
    if (quiz.status !== 'approved') {
      return { kind: 'error', message: 'Approve this quiz before printing its answer key.' };
    }
    const body = QuizBodySchema.parse(quiz.body);
    return {
      kind: 'key',
      title: quiz.title,
      language: body.language,
      rows: body.questions.map((question, index) => ({
        number: index + 1,
        prompt: question.prompt,
        answer: correctAnswer(question),
        rationale: hasText(question.answer?.rationale) ? question.answer.rationale : null,
        criteria: question.answer?.criteria ?? [],
        points: question.points,
      })),
    };
  } catch {
    return { kind: 'error', message: 'Could not load the answer key. It needs a connection.' };
  }
}
