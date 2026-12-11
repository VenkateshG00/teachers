/**
 * Where Class Mode takes a quiz and its answers from: the server whenever it can
 * be reached, the copy on the device only when it cannot.
 *
 * The offline store is the real one, over fake-indexeddb; only the API is faked.
 */

import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  findAnswers,
  findClassQuiz,
  lessonGoneMessage,
  type ClassQuiz,
  type Get,
} from '../../src/screens/class-mode-sources.js';
import {
  clearAccount,
  getOfflineAnswers,
  getOfflineQuizForLesson,
  getOfflinePresentation,
  isDownloaded,
  removeOfflineQuiz,
  saveForOffline,
} from '../../src/lib/offline.js';

const USER = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const LESSON = 'lesson-1';

const presentationOf = (prompt: string): never =>
  ({ language: 'en', instructions: { en: '', te: '' }, questions: [{ id: 'q1', prompt }] }) as never;

const answersOf = (choiceId: string) => [
  { id: 'q1', answer: { choiceId, expected: null, rationale: null, criteria: [] } },
];

const apiError = (code: string, status: number): Error =>
  Object.assign(new Error(code), { code, status });

const download = (): Promise<boolean> =>
  saveForOffline(USER, {
    lessonId: LESSON,
    title: 'Lesson',
    subjectName: '',
    periodDate: null,
    presentation: { title: 'Lesson', language: 'en', sections: [] } as never,
    quiz: { id: 'quiz-1', title: 'Saved quiz', presentation: presentationOf('saved') },
    answers: answersOf('a'),
  });

interface Server {
  /** Ids of the approved quizzes linked to the lesson. */
  approved?: string[];
  /** Whether any quiz, in any status, is linked. */
  anyLinked?: boolean;
  /** Thrown for any path containing the key. */
  fail?: Record<string, Error>;
}

const server =
  ({ approved = [], anyLinked = approved.length > 0, fail = {} }: Server): Get =>
  <T>(path: string): Promise<T> => {
    const failure = Object.entries(fail).find(([part]) => path.includes(part));
    if (failure) return Promise.reject(failure[1]);
    const reply = (value: unknown): Promise<T> => Promise.resolve(value as T);
    if (path.endsWith('/presentation')) {
      return reply({ title: 'Server quiz', presentation: presentationOf('server') });
    }
    if (path.endsWith('/answers')) return reply({ answers: answersOf('b') });
    if (path.includes('status=approved')) return reply({ quizzes: approved.map((id) => ({ id })) });
    return reply({ quizzes: anyLinked ? [{ id: 'quiz-1' }] : [] });
  };

const find = (get: Get, online = true) =>
  findClassQuiz({ get, online, userId: USER, lessonId: LESSON });

const unreachable = { '/api/': apiError('network', 0) };

beforeEach(async () => {
  await clearAccount(USER);
  await download();
});

const expectDropped = async (): Promise<void> => {
  expect(await getOfflineQuizForLesson(USER, LESSON)).toBeNull();
  expect(await getOfflineAnswers(USER, 'quiz-1')).toBeNull();
  // The lesson itself stays downloaded.
  expect(await isDownloaded(USER, LESSON)).toBe(true);
};

describe('the quiz, when the server answers', () => {
  it('is the server’s copy even though one is on the device', async () => {
    const found = await find(server({ approved: ['quiz-1'] }));

    expect(found).toMatchObject({ kind: 'quiz', quiz: { title: 'Server quiz', source: 'server' } });
    expect(await getOfflineAnswers(USER, 'quiz-1')).not.toBeNull();
  });

  it('is withheld and deleted once returned to draft', async () => {
    expect(await find(server({ anyLinked: true }))).toEqual({ kind: 'not_approved' });
    await expectDropped();
  });

  it('is withheld and deleted once trashed or unlinked', async () => {
    expect(await find(server({}))).toEqual({ kind: 'none' });
    await expectDropped();
  });

  it('is replaced when a different quiz is now the lesson’s', async () => {
    const found = await find(server({ approved: ['quiz-2'] }));

    expect(found).toMatchObject({ quiz: { id: 'quiz-2', source: 'server' } });
    await expectDropped();
  });

  it('is deleted when it is pulled between the list and the fetch', async () => {
    const found = await find(
      server({
        approved: ['quiz-1'],
        fail: { '/presentation': apiError('quiz_not_approved', 409) },
      }),
    );

    expect(found).toEqual({ kind: 'not_approved' });
    await expectDropped();
  });

  it('does not fall back to the device when the request is refused', async () => {
    const found = await find(server({ fail: { '/api/': apiError('account_suspended', 403) } }));
    expect(found).toEqual({ kind: 'refused' });
  });
});

describe('the quiz, when the server cannot be asked', () => {
  const device = { kind: 'quiz', quiz: { title: 'Saved quiz', source: 'device' } };

  it('is the device copy when offline', async () => {
    expect(await find(server({}), false)).toMatchObject(device);
  });

  it.each([
    ['a dropped connection', apiError('network', 0)],
    ['a server fault', apiError('upstream_unavailable', 503)],
    ['a sign-in refresh that threw', new TypeError('fetch failed')],
  ])('is the device copy after %s', async (_name, error) => {
    expect(await find(server({ fail: { '/api/': error } }))).toMatchObject(device);
  });

  it('says so when there is no device copy', async () => {
    await clearAccount(USER);
    expect(await find(server({}), false)).toEqual({ kind: 'unreachable' });
  });
});

describe('a device store that fails while the quiz is being dropped', () => {
  afterEach(() => vi.restoreAllMocks());

  const failing = (method: 'put' | 'delete'): void => {
    vi.spyOn(IDBObjectStore.prototype, method).mockImplementation(() => {
      throw new DOMException('injected', 'UnknownError');
    });
  };

  it.each(['put', 'delete'] as const)('keeps the lesson when %s fails', async (method) => {
    failing(method);
    await expect(removeOfflineQuiz(USER, LESSON)).rejects.toThrow('injected');
    // And Class Mode still withholds the draft.
    expect(await find(server({ anyLinked: true }))).toEqual({ kind: 'not_approved' });
    vi.restoreAllMocks();

    expect(await getOfflinePresentation(USER, LESSON)).not.toBeNull();
    expect(await isDownloaded(USER, LESSON)).toBe(true);
  });

  it('stops offering the quiz even if its records cannot be deleted', async () => {
    failing('delete');
    await expect(removeOfflineQuiz(USER, LESSON)).rejects.toThrow('injected');
    vi.restoreAllMocks();

    expect(await getOfflineQuizForLesson(USER, LESSON)).toBeNull();
  });
});

describe('revealing an answer', () => {
  const quiz = (source: ClassQuiz['source'], prompt: string): ClassQuiz => ({
    id: 'quiz-1',
    title: 'Quiz',
    presentation: presentationOf(prompt),
    source,
  });

  const reveal = (shown: ClassQuiz, get: Get, online = true) =>
    findAnswers({ get, online, userId: USER, quiz: shown });

  it('asks the server for a quiz that came from the server', async () => {
    expect(await reveal(quiz('server', 'server'), server({}))).toEqual(answersOf('b'));
  });

  it('uses the device for a quiz that came from the device', async () => {
    expect(await reveal(quiz('device', 'saved'), server({}))).toEqual(answersOf('a'));
  });

  it('uses saved answers if the connection drops and the questions are the same', async () => {
    expect(await reveal(quiz('server', 'saved'), server({ fail: unreachable }))).toEqual(
      answersOf('a'),
    );
    expect(await reveal(quiz('server', 'saved'), server({}), false)).toEqual(answersOf('a'));
  });

  it('never puts saved answers under questions that have since changed', async () => {
    expect(await reveal(quiz('server', 'server'), server({ fail: unreachable }))).toBeNull();
    expect(await reveal(quiz('server', 'server'), server({}), false)).toBeNull();
  });

  const unsaved = async (prompt: string) => {
    await saveForOffline(USER, {
      lessonId: LESSON,
      title: 'Lesson',
      subjectName: '',
      periodDate: null,
      presentation: { title: 'Lesson', language: 'en', sections: [] } as never,
      quiz: { id: 'quiz-1', title: 'Saved quiz', presentation: presentationOf(prompt) },
      answers: null,
    });
    return reveal(quiz('device', prompt), server({}));
  };

  it('checks the questions match before giving a device quiz the server’s answers', async () => {
    expect(await unsaved('server')).toEqual(answersOf('b'));
    expect(await unsaved('saved')).toBeNull();
  });

  it('does not use saved answers when the server refuses', async () => {
    const refused = server({ fail: { '/answers': apiError('not_found', 404) } });
    expect(await reveal(quiz('server', 'saved'), refused)).toBeNull();
  });
});

describe('the message for a lesson that has gone', () => {
  const trash =
    (ids: string[]): Get =>
    <T>(): Promise<T> =>
      Promise.resolve({ items: ids.map((id) => ({ kind: 'lesson', id })) } as T);

  it('mentions the trash only when the lesson is in it', async () => {
    expect(await lessonGoneMessage(trash([LESSON]), LESSON)).toContain('in your trash');
    expect(await lessonGoneMessage(trash([]), LESSON)).not.toContain('trash');
  });
});
