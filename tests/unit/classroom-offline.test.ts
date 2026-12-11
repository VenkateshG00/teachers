/**
 * What a teacher's phone holds, and when it is allowed to show it.
 *
 * The offline store is the real one over fake-indexeddb; only the API is faked.
 */

import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it } from 'vitest';
import { loadClassLesson, type Get } from '../../src/screens/class-mode-sources.js';
import {
  reconcileDownloads,
  refreshAfterChange,
  saveDownload,
} from '../../src/screens/Downloads-sync.js';
import { loadPrintableLesson, loadWorksheet } from '../../src/screens/WorksheetPrint-load.js';
import {
  clearAccount,
  getDownload,
  getOfflineAnswers,
  getOfflinePresentation,
  getOfflineQuizForLesson,
  isDownloaded,
  saveForOffline,
} from '../../src/lib/offline.js';

const USER = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const LESSON = 'lesson-1';

const apiError = (code: string, status = 0): Error =>
  Object.assign(new Error(code), { code, status });

interface Server {
  title?: string;
  quiz?: { id: string; prompt: string; choice: string } | null;
  /** Thrown for any path containing the key. */
  fail?: Record<string, Error>;
}

const server =
  ({ title = 'New title', quiz = null, fail = {} }: Server = {}): Get =>
  <T>(path: string): Promise<T> => {
    const failure = Object.entries(fail).find(([part]) => path.includes(part));
    if (failure) return Promise.reject(failure[1]);
    const reply = (value: unknown): Promise<T> => Promise.resolve(value as T);
    if (path === '/api/trash') return reply({ items: [] });
    if (path.startsWith('/api/lessons/') && path.endsWith('/presentation')) {
      return reply({ presentation: { title, language: 'en', sections: [] } });
    }
    if (path.startsWith('/api/lessons/')) return reply({ lesson: { title } });
    if (path.endsWith('/presentation')) {
      return reply({ title: 'Quiz', presentation: { questions: [{ id: 'q1', prompt: quiz?.prompt }] } });
    }
    if (path.endsWith('/answers')) {
      return reply({ answers: [{ id: 'q1', answer: { choiceId: quiz?.choice } }] });
    }
    return reply({ quizzes: quiz ? [{ id: quiz.id }] : [] });
  };

const QUIZ = { id: 'quiz-1', prompt: 'new prompt', choice: 'b' };

const hold = (lessonId = LESSON): Promise<boolean> =>
  saveForOffline(USER, {
    lessonId,
    title: 'Old title',
    subjectName: '',
    periodDate: '2026-12-01',
    presentation: { title: 'Old title', language: 'en', sections: [] } as never,
    quiz: { id: 'quiz-1', title: 'Quiz', presentation: { questions: [] } as never },
    answers: [{ id: 'q1', answer: null }],
  });

beforeEach(async () => {
  await clearAccount(USER);
});

const classLoad = (get: Get, online: boolean, onScreen: boolean) =>
  loadClassLesson({ get, online, userId: USER, lessonId: LESSON, onScreen: () => onScreen });

describe('Class Mode, when the connection changes', () => {
  it('keeps a lesson on screen that was never downloaded when signal drops', async () => {
    expect(await classLoad(server(), false, true)).toEqual({ kind: 'keep' });
  });

  it('keeps what is on screen when the refetch cannot reach the server', async () => {
    const get = server({ fail: { '/api/': apiError('network') } });
    expect(await classLoad(get, true, true)).toEqual({ kind: 'keep' });
  });

  it('says what to do when nothing is on screen or on the phone', async () => {
    expect(await classLoad(server(), false, false)).toMatchObject({ kind: 'error' });
  });

  it('opens the device copy offline', async () => {
    await hold();
    expect(await classLoad(server(), false, false)).toMatchObject({
      kind: 'lesson',
      source: 'device',
    });
  });

  it.each(['account_suspended', 'not_a_member'])(
    'does not open the saved copy when the server says %s, and keeps it',
    async (code) => {
      await hold();
      const get = server({ fail: { '/presentation': apiError(code, 403) } });

      expect(await classLoad(get, true, false)).toMatchObject({ kind: 'error' });
      expect(await isDownloaded(USER, LESSON)).toBe(true);
    },
  );

  it.each(['not_found', 'lesson_not_approved'])(
    'removes the download and shows nothing when the server says %s',
    async (code) => {
      await hold();
      const get = server({ fail: { '/presentation': apiError(code, 409) } });

      expect(await classLoad(get, true, false)).toMatchObject({ kind: 'error' });
      expect(await getOfflinePresentation(USER, LESSON)).toBeNull();
      expect(await getOfflineAnswers(USER, 'quiz-1')).toBeNull();
    },
  );
});

describe.each([
  ['the worksheet', loadWorksheet],
  ['the printed lesson', loadPrintableLesson],
] as const)('%s', (_name, load) => {
  it.each(['not_found', 'lesson_not_approved'])(
    'does not use or keep the device copy after %s',
    async (code) => {
      await hold();
      const get = server({ fail: { '/api/lessons/': apiError(code, 409) } });

      expect(await load({ get, userId: USER, lessonId: LESSON })).toMatchObject({ kind: 'error' });
      expect(await getDownload(USER, LESSON)).toBeNull();
    },
  );

  it('leaves the download alone when the server cannot be reached', async () => {
    await hold();
    const get = server({ fail: { '/api/': apiError('network') } });

    await load({ get, userId: USER, lessonId: LESSON });
    expect(await isDownloaded(USER, LESSON)).toBe(true);
  });
});

describe('Ready offline', () => {
  const save = (get: Get) => saveDownload(get, USER, LESSON, { periodDate: null });

  it('is not claimed when the quiz answers could not be fetched', async () => {
    const result = await save(server({ quiz: QUIZ, fail: { '/answers': apiError('network') } }));

    expect(result.ready).toBe(false);
    expect(await isDownloaded(USER, LESSON)).toBe(false);
  });

  it('is claimed with lesson, quiz and answers all held', async () => {
    expect((await save(server({ quiz: QUIZ }))).ready).toBe(true);
    expect(await getOfflineAnswers(USER, 'quiz-1')).not.toBeNull();
  });

  it('refreshes the held copy after a change', async () => {
    await hold();

    expect(await refreshAfterChange(server({ quiz: QUIZ }), USER, LESSON)).toBe('refreshed');
    expect((await getOfflinePresentation(USER, LESSON))?.title).toBe('New title');
    expect(JSON.stringify(await getOfflineAnswers(USER, 'quiz-1'))).toContain('"b"');
    expect((await getDownload(USER, LESSON))?.periodDate).toBe('2026-12-01');
  });

  it('is withdrawn when the refresh fails', async () => {
    await hold();
    const get = server({ fail: { '/api/': apiError('network') } });

    expect(await refreshAfterChange(get, USER, LESSON)).toBe('stale');
    expect(await isDownloaded(USER, LESSON)).toBe(false);
    expect(await getOfflinePresentation(USER, LESSON)).not.toBeNull();
  });

  it('drops a quiz that is no longer approved', async () => {
    await hold();

    expect(await refreshAfterChange(server(), USER, LESSON)).toBe('refreshed');
    expect(await getOfflineQuizForLesson(USER, LESSON)).toBeNull();
    expect(await getOfflineAnswers(USER, 'quiz-1')).toBeNull();
  });

  it('removes a lesson returned to draft', async () => {
    await hold();
    const get = server({ fail: { '/api/lessons/': apiError('lesson_not_approved', 409) } });

    expect(await refreshAfterChange(get, USER, LESSON)).toBe('removed');
    expect(await getDownload(USER, LESSON)).toBeNull();
  });

  it('does not download a lesson that was never held', async () => {
    expect(await refreshAfterChange(server(), USER, LESSON)).toBe('not_held');
    expect(await getDownload(USER, LESSON)).toBeNull();
  });
});

describe('opening Downloads with signal', () => {
  it('removes what the server now refuses and refreshes the rest', async () => {
    await hold('lesson-1');
    await hold('lesson-2');
    const get = server({ fail: { '/api/lessons/lesson-2/': apiError('not_found', 404) } });

    expect(await reconcileDownloads(get, USER)).toEqual({ removed: ['Old title'] });
    expect(await getDownload(USER, 'lesson-2')).toBeNull();
    expect((await getDownload(USER, 'lesson-1'))?.title).toBe('New title');
  });

  it('changes nothing and stops asking when the server is out of reach', async () => {
    await hold('lesson-1');
    await hold('lesson-2');
    let asked = 0;
    const get: Get = () => {
      asked += 1;
      return Promise.reject(apiError('rate_limited', 429));
    };

    expect(await reconcileDownloads(get, USER)).toEqual({ removed: [] });
    expect(asked).toBe(1);
    expect(await isDownloaded(USER, 'lesson-2')).toBe(true);
  });
});

describe('a quiz that has gone, met while refreshing', () => {
  it.each(['/api/quizzes/quiz-1/presentation', '/api/quizzes/quiz-1/answers'])(
    'takes only the quiz, not the lesson (%s)',
    async (path) => {
      await hold();
      const get = server({ quiz: QUIZ, fail: { [path]: apiError('not_found', 404) } });

      expect(await refreshAfterChange(get, USER, LESSON)).toBe('refreshed');
      expect(await isDownloaded(USER, LESSON)).toBe(true);
      expect(await getOfflineQuizForLesson(USER, LESSON)).toBeNull();
    },
  );
});

describe('two refreshes of one lesson', () => {
  /** Answers like `server`, but only once released. */
  const slow = (get: Get) => {
    let release = (): void => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const waiting: Get = async <T>(path: string): Promise<T> => {
      await gate;
      return get<T>(path);
    };
    return { get: waiting, release };
  };

  it('are applied in order, so an older fetch cannot land last', async () => {
    await hold();
    const older = slow(server({ title: 'Older' }));
    const first = refreshAfterChange(older.get, USER, LESSON);
    const second = refreshAfterChange(server({ title: 'Newer' }), USER, LESSON);
    await new Promise((resolve) => setTimeout(resolve, 20));
    older.release();
    await Promise.all([first, second]);

    expect((await getDownload(USER, LESSON))?.title).toBe('Newer');
  });

  it.each(['refresh', 'manual save'])(
    'are not left ready by an older %s when the newer one failed',
    async (kind) => {
      await hold();
      const older = slow(server());
      const first =
        kind === 'refresh'
          ? refreshAfterChange(older.get, USER, LESSON)
          : saveDownload(older.get, USER, LESSON, { periodDate: null });
      const failing = server({ fail: { '/api/': apiError('network') } });
      const second = refreshAfterChange(failing, USER, LESSON);
      await new Promise((resolve) => setTimeout(resolve, 20));
      older.release();
      await Promise.all([first, second]);

      expect(await isDownloaded(USER, LESSON)).toBe(false);
    },
  );
});
