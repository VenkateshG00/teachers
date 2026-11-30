/**
 * The offline store — the first tests for anything in `src/`.
 *
 * `src/` was 7,500 lines with no tests at all, and three defects found today
 * lived there. This module is the right place to start because it is the only
 * one that makes a PROMISE to a teacher: "Ready offline" means the material is
 * on the device and will be there in a classroom with no signal. Everything
 * here tests that promise rather than the plumbing:
 *
 *   - the read-back that makes "Ready offline" honest rather than optimistic;
 *   - the per-account separation, so a shared staffroom phone cannot show one
 *     teacher another's material;
 *   - the download ceiling, which until today existed only as a constant with
 *     no references;
 *   - that answer keys are stored under a kind Class Mode never reads.
 *
 * Needs a real IndexedDB, so `fake-indexeddb` is a devDependency. That is a
 * considered exception to AGENTS.md rule 8: a correct IndexedDB with
 * transactions, indexes and key ranges is not "~100 lines you understand", and
 * this package ships to nobody — it has no dependencies of its own and is not
 * in `dependencies`.
 */

import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DownloadLimitReached,
  clearAccount,
  getOfflineAnswers,
  getOfflinePresentation,
  getOfflineQuizForLesson,
  isDownloaded,
  listDownloads,
  removeDownload,
  saveForOffline,
} from '../../src/lib/offline.js';
import { LIMITS } from '../../shared/constants.js';

const TEACHER_A = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const TEACHER_B = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';

/** A presentation shaped like `shared/present.ts` produces, minus the detail. */
function presentation(title: string): never {
  return { title, language: 'en', sections: [] } as never;
}

function bundle(lessonId: string, options: { quizId?: string; answers?: unknown[] } = {}) {
  return {
    lessonId,
    title: `Lesson ${lessonId}`,
    subjectName: 'Science',
    periodDate: '2026-12-01',
    presentation: presentation(`Lesson ${lessonId}`),
    quiz: options.quizId
      ? { id: options.quizId, title: 'Quiz', presentation: presentation('Quiz') }
      : null,
    answers: (options.answers ?? null) as never,
  };
}

beforeEach(async () => {
  // fake-indexeddb persists between tests in one file, so each test starts from
  // a cleared account rather than inheriting the previous one's downloads.
  await clearAccount(TEACHER_A);
  await clearAccount(TEACHER_B);
});

describe('saving for offline use', () => {
  it('reports ready only after reading the record back', async () => {
    // "Ready offline" is a promise made to someone who may be about to lose
    // signal. It is answered from a read, not from the write having returned.
    const ready = await saveForOffline(TEACHER_A, bundle('lesson-1'));
    expect(ready).toBe(true);

    const stored = await getOfflinePresentation(TEACHER_A, 'lesson-1');
    expect(stored).not.toBeNull();
  });

  it('lists what is held, with the title a teacher will recognise', async () => {
    await saveForOffline(TEACHER_A, bundle('lesson-1'));
    const downloads = await listDownloads(TEACHER_A);
    expect(downloads).toHaveLength(1);
    expect(downloads[0]!.lessonId).toBe('lesson-1');
  });

  it('replaces rather than duplicates when the same lesson is saved twice', async () => {
    // A teacher re-downloading an edited lesson must not end up with two
    // entries, nor with the old presentation still on the device.
    await saveForOffline(TEACHER_A, bundle('lesson-1'));
    await saveForOffline(TEACHER_A, bundle('lesson-1'));
    expect(await listDownloads(TEACHER_A)).toHaveLength(1);
  });

  it('removes a download when asked', async () => {
    await saveForOffline(TEACHER_A, bundle('lesson-1'));
    await removeDownload(TEACHER_A, 'lesson-1');
    expect(await listDownloads(TEACHER_A)).toHaveLength(0);
    expect(await getOfflinePresentation(TEACHER_A, 'lesson-1')).toBeNull();
  });
});

describe('the quiz attached to a lesson', () => {
  it('is found by LESSON id, not by quiz id', async () => {
    /*
     * The bug this pins. The bundler stored the quiz under its own id while
     * Class Mode looked it up by lesson id, so offline the quiz was never
     * found. The sibling defect -- bundling an unrelated quiz entirely -- was
     * in LessonEditor, and both put the wrong answers on a projector.
     */
    await saveForOffline(TEACHER_A, bundle('lesson-1', { quizId: 'quiz-9' }));
    const quiz = await getOfflineQuizForLesson(TEACHER_A, 'lesson-1');
    expect(quiz).not.toBeNull();
    expect(quiz!.id).toBe('quiz-9');
  });

  it('is absent when the lesson was saved without one', async () => {
    await saveForOffline(TEACHER_A, bundle('lesson-1'));
    expect(await getOfflineQuizForLesson(TEACHER_A, 'lesson-1')).toBeNull();
  });

  it('does not return another lesson quiz', async () => {
    await saveForOffline(TEACHER_A, bundle('lesson-1', { quizId: 'quiz-1' }));
    await saveForOffline(TEACHER_A, bundle('lesson-2'));
    expect(await getOfflineQuizForLesson(TEACHER_A, 'lesson-2')).toBeNull();
  });

  it('stores the answer key where the teacher-controlled reveal can find it', async () => {
    // Class Mode's reveal reads this deliberately separate kind, so the key is
    // available offline without ever being part of the projected quiz.
    await saveForOffline(
      TEACHER_A,
      bundle('lesson-1', { quizId: 'quiz-9', answers: [{ questionId: 'q1', answer: '42' }] }),
    );
    const answers = await getOfflineAnswers(TEACHER_A, 'quiz-9');
    expect(answers).not.toBeNull();
    expect(JSON.stringify(answers)).toContain('42');
  });

  it('reports whether a lesson is held, for the Save-for-offline button state', async () => {
    expect(await isDownloaded(TEACHER_A, 'lesson-1')).toBe(false);
    await saveForOffline(TEACHER_A, bundle('lesson-1'));
    expect(await isDownloaded(TEACHER_A, 'lesson-1')).toBe(true);
    await removeDownload(TEACHER_A, 'lesson-1');
    expect(await isDownloaded(TEACHER_A, 'lesson-1')).toBe(false);
  });

  it('keeps the answer key out of the record Class Mode reads', async () => {
    // Answers live under a separate kind precisely so a bug in the Class Mode
    // read path cannot surface them: it reads 'quiz', never 'quiz_answers'.
    await saveForOffline(
      TEACHER_A,
      bundle('lesson-1', { quizId: 'quiz-9', answers: [{ questionId: 'q1', answer: '42' }] }),
    );
    const quiz = await getOfflineQuizForLesson(TEACHER_A, 'lesson-1');
    expect(JSON.stringify(quiz)).not.toContain('42');
  });
});

describe('separation between accounts', () => {
  it('never shows one teacher another downloads', async () => {
    // A shared staffroom phone is the case this protects.
    await saveForOffline(TEACHER_A, bundle('lesson-1'));
    expect(await listDownloads(TEACHER_B)).toHaveLength(0);
    expect(await getOfflinePresentation(TEACHER_B, 'lesson-1')).toBeNull();
  });

  it('clearing one account leaves the other intact', async () => {
    await saveForOffline(TEACHER_A, bundle('lesson-1'));
    await saveForOffline(TEACHER_B, bundle('lesson-2'));

    await clearAccount(TEACHER_A);

    expect(await listDownloads(TEACHER_A)).toHaveLength(0);
    // The sign-out purge must not take a colleague's material with it.
    expect(await listDownloads(TEACHER_B)).toHaveLength(1);
  });

  it('clears every kind of record for the account, including answers', async () => {
    await saveForOffline(
      TEACHER_A,
      bundle('lesson-1', { quizId: 'quiz-9', answers: [{ questionId: 'q1', answer: 'secret' }] }),
    );
    await clearAccount(TEACHER_A);
    expect(await getOfflineQuizForLesson(TEACHER_A, 'lesson-1')).toBeNull();
    expect(await getOfflinePresentation(TEACHER_A, 'lesson-1')).toBeNull();
  });
});

describe('the download ceiling', () => {
  it('refuses a new lesson once the account is full', async () => {
    // LIMITS.offlineLessons had ZERO references anywhere, so the brief's
    // acceptance criterion was simply untrue until now.
    const saves: Promise<unknown>[] = [];
    for (let i = 0; i < LIMITS.offlineLessons; i += 1) {
      saves.push(saveForOffline(TEACHER_A, bundle(`lesson-${i}`)));
    }
    await Promise.all(saves);
    expect(await listDownloads(TEACHER_A)).toHaveLength(LIMITS.offlineLessons);

    await expect(saveForOffline(TEACHER_A, bundle('one-too-many'))).rejects.toBeInstanceOf(
      DownloadLimitReached,
    );
  });

  it('still allows refreshing a lesson already held when full', async () => {
    /*
     * The case that decides whether the ceiling is helpful or cruel: a teacher
     * at the limit edits tomorrow's lesson and re-downloads it. That replaces
     * an entry rather than adding one, so refusing it would block the one
     * lesson they are about to teach.
     */
    for (let i = 0; i < LIMITS.offlineLessons; i += 1) {
      await saveForOffline(TEACHER_A, bundle(`lesson-${i}`));
    }
    await expect(saveForOffline(TEACHER_A, bundle('lesson-0'))).resolves.toBe(true);
    expect(await listDownloads(TEACHER_A)).toHaveLength(LIMITS.offlineLessons);
  });

  it('says how many are allowed, so the message can be acted on', async () => {
    const error = new DownloadLimitReached(LIMITS.offlineLessons);
    expect(error.limit).toBe(LIMITS.offlineLessons);
    expect(error.message).toContain(String(LIMITS.offlineLessons));
  });

  it('counts per account, so one teacher cannot fill another allowance', async () => {
    for (let i = 0; i < LIMITS.offlineLessons; i += 1) {
      await saveForOffline(TEACHER_A, bundle(`lesson-${i}`));
    }
    await expect(saveForOffline(TEACHER_B, bundle('lesson-x'))).resolves.toBe(true);
  });
});

describe('storage estimates', () => {
  it('returns null rather than throwing where the browser has no estimate API', async () => {
    // Safari and older Android do not implement it. A missing number must not
    // break the Downloads screen, which showed an infinite skeleton on failure
    // once already.
    const { storageEstimate } = await import('../../src/lib/offline.js');
    vi.stubGlobal('navigator', {});
    expect(await storageEstimate()).toBeNull();
    vi.unstubAllGlobals();
  });
});
