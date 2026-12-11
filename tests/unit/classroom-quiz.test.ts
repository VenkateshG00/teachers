/** Sharing a quiz from the interface, and its teacher-only answer key. */

import { describe, expect, it, vi } from 'vitest';
import { loadAnswerKey } from '../../src/screens/AnswerKeyPrint-load.js';
import { publishQuiz } from '../../src/screens/QuizEditor-publish.js';
import { openPathFor } from '../../src/screens/Resources-open.js';

const body = {
  version: 1,
  language: 'en',
  instructions: { en: '', te: '' },
  questions: [
    {
      id: 'q1',
      type: 'multiple_choice',
      prompt: { en: 'Two and two?', te: '' },
      choices: [
        { id: 'a', text: { en: 'Three', te: '' } },
        { id: 'b', text: { en: 'Four', te: '' } },
      ],
      diagrams: [],
      points: 1,
      answer: { choiceId: 'b', expected: null, rationale: { en: 'Count them.', te: '' }, criteria: [] },
    },
  ],
};

const reply =
  (value: unknown) =>
  <T>(): Promise<T> =>
    Promise.resolve(value as T);

describe('the answer key', () => {
  const quiz = { title: 'Sums', status: 'approved', body };

  it('lists each question with its correct answer and reason', async () => {
    const key = await loadAnswerKey(reply({ quiz, shared: false }), 'quiz-1');

    expect(key).toMatchObject({
      kind: 'key',
      title: 'Sums',
      rows: [
        {
          number: 1,
          prompt: { en: 'Two and two?' },
          answer: { en: 'B) Four', te: '' },
          rationale: { en: 'Count them.' },
        },
      ],
    });
  });

  it('is refused for a colleague’s quiz', async () => {
    const key = await loadAnswerKey(reply({ quiz, shared: true }), 'quiz-1');
    expect(key.kind).toBe('error');
  });

  it('is refused until the quiz is approved', async () => {
    const get = reply({ quiz: { ...quiz, status: 'draft' }, shared: false });
    expect((await loadAnswerKey(get, 'quiz-1')).kind).toBe('error');
  });
});

describe('publishing a quiz to the library', () => {
  it('publishes the quiz', async () => {
    const post = vi.fn(reply({}));
    const message = await publishQuiz({ get: reply({ resources: [] }), post }, 'quiz-1', ' Sums ');

    expect(post).toHaveBeenCalledWith('/api/resources/publish', {
      kind: 'quiz',
      id: 'quiz-1',
      title: 'Sums',
    });
    expect(message).toContain('Resources');
  });

  it('does not add a second entry for the same quiz', async () => {
    const post = vi.fn(reply({}));
    const get = reply({ resources: [{ quiz_id: 'quiz-1' }] });
    await publishQuiz({ get, post }, 'quiz-1', 'Sums');
    expect(post).not.toHaveBeenCalled();
  });
});

describe('opening a library entry', () => {
  it('goes to the lesson or the quiz it names', () => {
    expect(openPathFor({ lesson_id: 'l', quiz_id: null })).toBe('/lessons/l');
    expect(openPathFor({ lesson_id: null, quiz_id: 'q' })).toBe('/quizzes/q');
    expect(openPathFor({ lesson_id: null, quiz_id: null })).toBeNull();
  });
});
