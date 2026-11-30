/**
 * Checking the model's arithmetic in a generated quiz.
 *
 * Lives in `worker/`, NOT in `shared/`, and that is a bundle decision rather
 * than a tidiness one.
 *
 * `shared/answer.ts` imports mathjs, which is 275 KB gzipped. The client
 * imports `shared/quiz.ts` for its schemas, so while this function lived
 * there, the only thing keeping mathjs out of the PWA was Rollup noticing that
 * no client code called it. That held today and would have broken silently the
 * first time anyone imported it from a screen — on a product whose users are
 * on rural connections.
 *
 * Here it cannot happen: the client has no path to this file at all. When
 * client-side marking is built it will load mathjs on demand, the way
 * `src/components/Maths.tsx` loads KaTeX.
 */

import { checkArithmetic } from '../../shared/answer.js';
import type { ParseFn } from '../../shared/answer.js';
import type { QuizBody } from '../../shared/quiz.js';

/**
 * Questions whose stated answer does not survive arithmetic.
 *
 * Checks the MODEL, not a pupil. An AI that writes "12 × 12 = 124" produces a
 * quiz a teacher may not check before thirty children copy it down, and the
 * mistake is invisible in a wall of plausible text. Rule 5 of the system
 * prompt already asks for correct arithmetic; this is what verifies it.
 *
 * Returns the ids of questions that are definitely WRONG. A question the
 * checker has no opinion on — which is most of them, because most questions
 * are words — is never reported. The caller surfaces these as a warning for
 * the teacher to look at, and never silently edits or discards a question:
 * deciding what a class is asked is the teacher's job.
 */
export async function findArithmeticErrors(body: QuizBody): Promise<string[]> {
  /*
   * Imported here, not at the top of the file. A static import costs 164 ms of
   * Worker cold start on EVERY request after an idle period — including Today,
   * which never generates a quiz. Quiz generation already takes seconds, so
   * loading it at that moment is free in comparison.
   */
  const { parse } = await import('mathjs');
  const parseFn = parse as unknown as ParseFn;

  const wrong: string[] = [];
  for (const question of body.questions) {
    const prompt = question.prompt.en.trim();
    const expected = question.answer?.expected?.en?.trim();
    if (!prompt || !expected) continue;
    if (checkArithmetic(parseFn, prompt, expected) === false) wrong.push(question.id);
  }
  return wrong;
}
