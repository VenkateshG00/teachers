/**
 * Where Class Mode takes a quiz and its answers from.
 *
 * The server whenever it can be reached, because only it knows whether a quiz is
 * still approved and still this lesson's. The copy on the device only when the
 * server cannot be reached. A download is a snapshot: it does not learn that the
 * quiz was later returned to draft or trashed.
 *
 * Kept apart from the screen so the choices can be tested without a DOM.
 */

import {
  getOfflineAnswers,
  getOfflinePresentation,
  getOfflineQuiz,
  getOfflineQuizForLesson,
  removeDownload,
  removeOfflineQuiz,
} from '../lib/offline.js';
import type { PresentationLesson, PresentationQuiz } from '../../shared/present.js';
import type { QuizAnswer } from '../../shared/quiz.js';

export type Get = <T>(path: string) => Promise<T>;

export interface ClassQuiz {
  readonly id: string;
  readonly title: string;
  readonly presentation: PresentationQuiz;
  readonly source: 'server' | 'device';
}

export type QuizLookup =
  | { readonly kind: 'quiz'; readonly quiz: ClassQuiz }
  | { readonly kind: 'none' | 'not_approved' | 'unreachable' | 'refused' };

type Answers = { id: string; answer: QuizAnswer | null }[];

export const errorCode = (error: unknown): string | undefined => {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : undefined;
};

/**
 * True when the server gave no answer about the material: no connection, a fault,
 * or a page that was not ours (`internal_error`, which a captive portal on school
 * wifi produces). A refusal such as 403 or 404 IS an answer.
 */
export function isUnreachable(error: unknown): boolean {
  const code = errorCode(error);
  const status = (error as { status?: number } | null)?.status ?? 0;
  return (
    code === undefined ||
    ['network', 'offline', 'upstream_unavailable', 'internal_error'].includes(code) ||
    status >= 500
  );
}

/**
 * The server saying this lesson may not be used: gone (trashed or withdrawn) or
 * no longer approved. Any device copy goes with it. Other failures, an expired
 * session among them, say nothing about the lesson.
 */
export const isRefusal = (error: unknown): boolean =>
  ['not_found', 'lesson_not_approved'].includes(errorCode(error) ?? '');

export type LessonLoad =
  | {
      readonly kind: 'lesson';
      readonly lesson: PresentationLesson;
      readonly source: 'server' | 'device';
    }
  /** Nothing better to show than what is already on screen. */
  | { readonly kind: 'keep' }
  | { readonly kind: 'error'; readonly message: string };

/**
 * The lesson for Class Mode. `onScreen` is asked AFTER any request, because a
 * connection that drops mid-lesson must never replace what the class is looking
 * at with an error, whether or not the lesson was ever downloaded.
 */
export async function loadClassLesson({
  get,
  online,
  userId,
  lessonId,
  onScreen,
}: {
  readonly get: Get;
  readonly online: boolean;
  readonly userId: string;
  readonly lessonId: string;
  readonly onScreen: () => boolean;
}): Promise<LessonLoad> {
  const fromDevice = async (message: string): Promise<LessonLoad> => {
    if (onScreen()) return { kind: 'keep' };
    const cached = await getOfflinePresentation(userId, lessonId).catch(() => null);
    return cached
      ? { kind: 'lesson', lesson: cached, source: 'device' }
      : { kind: 'error', message };
  };

  // No point waiting for a timeout in front of a class. The message says what
  // the teacher can DO: /downloads reads the device only, so it always opens.
  if (!online) {
    return fromDevice(
      'This lesson is not saved on this phone, and there is no signal. See what is downloaded on this device — anything listed there opens without a connection.',
    );
  }

  try {
    const { presentation } = await get<{ presentation: PresentationLesson }>(
      `/api/lessons/${lessonId}/presentation`,
    );
    return { kind: 'lesson', lesson: presentation, source: 'server' };
  } catch (error) {
    // Refused on purpose, so the device copy must NOT be shown, and is dropped.
    if (isRefusal(error)) {
      await removeDownload(userId, lessonId).catch(() => undefined);
      return {
        kind: 'error',
        message:
          errorCode(error) === 'not_found'
            ? await lessonGoneMessage(get, lessonId)
            : (error as Error).message,
      };
    }
    // The account is refused, so the saved copy is not theirs to open either. It
    // is kept: the suspension may be lifted.
    if (['account_suspended', 'not_a_member'].includes(errorCode(error) ?? '')) {
      return { kind: 'error', message: (error as Error).message };
    }
    return fromDevice('Could not open this lesson, and no offline copy is saved on this device.');
  }
}

/** Best effort: whatever happens here, the caller does not project the old copy. */
const dropOfflineQuiz = (userId: string, lessonId: string): Promise<void> =>
  removeOfflineQuiz(userId, lessonId).catch(() => undefined);

export async function findClassQuiz({
  get,
  online,
  userId,
  lessonId,
}: {
  readonly get: Get;
  readonly online: boolean;
  readonly userId: string;
  readonly lessonId: string;
}): Promise<QuizLookup> {
  // Storage can be blocked outright (private browsing); that is "no copy".
  const saved = await getOfflineQuizForLesson(userId, lessonId).catch(() => null);
  const fromDevice = (): QuizLookup =>
    saved ? { kind: 'quiz', quiz: { ...saved, source: 'device' } } : { kind: 'unreachable' };

  if (!online) return fromDevice();

  /*
   * Matched to THIS lesson in SQL. Taking the first of all the teacher's quizzes
   * once put an unrelated quiz, and its answers, on the projector.
   */
  const linkedPath = `/api/quizzes?scope=mine&lessonId=${lessonId}`;
  let approved: { id: string }[];
  try {
    ({ quizzes: approved } = await get<{ quizzes: { id: string }[] }>(
      `${linkedPath}&status=approved&limit=100`,
    ));
  } catch (error) {
    return isUnreachable(error) ? fromDevice() : { kind: 'refused' };
  }

  const savedIsCurrent = saved !== null && approved.some((quiz) => quiz.id === saved.id);
  if (saved && !savedIsCurrent) await dropOfflineQuiz(userId, lessonId);

  const linked = approved[0];
  try {
    if (!linked) {
      const any = await get<{ quizzes: unknown[] }>(`${linkedPath}&limit=1`);
      return { kind: any.quizzes.length > 0 ? 'not_approved' : 'none' };
    }
    const response = await get<{ title: string; presentation: PresentationQuiz }>(
      `/api/quizzes/${linked.id}/presentation`,
    );
    return {
      kind: 'quiz',
      quiz: {
        id: linked.id,
        title: response.title,
        presentation: response.presentation,
        source: 'server',
      },
    };
  } catch (error) {
    if (isUnreachable(error)) return savedIsCurrent ? fromDevice() : { kind: 'unreachable' };
    // Pulled between the list and the fetch.
    const code = errorCode(error);
    if (code !== 'quiz_not_approved' && code !== 'not_found') return { kind: 'refused' };
    if (saved && saved.id === linked?.id) await dropOfflineQuiz(userId, lessonId);
    return { kind: code === 'not_found' ? 'none' : 'not_approved' };
  }
}

/**
 * The answers for the quiz on screen, from the same place as its questions.
 * Null means they cannot be shown just now.
 *
 * A quiz from the server may use saved answers only if the connection has gone
 * AND the saved questions are identical to the ones on screen: question ids are
 * reused across edits, so an old key could otherwise sit under a new question.
 * The same holds in reverse: a quiz from the device with no saved answers takes
 * the server's only if the server still has the same questions.
 */
export async function findAnswers({
  get,
  online,
  userId,
  quiz,
}: {
  readonly get: Get;
  readonly online: boolean;
  readonly userId: string;
  readonly quiz: ClassQuiz;
}): Promise<Answers | null> {
  const saved = (): Promise<Answers | null> =>
    getOfflineAnswers(userId, quiz.id).catch(() => null);
  const savedIfSameQuestions = async (): Promise<Answers | null> => {
    const copy = await getOfflineQuiz(userId, quiz.id).catch(() => null);
    return copy && JSON.stringify(copy.presentation) === JSON.stringify(quiz.presentation)
      ? saved()
      : null;
  };

  if (quiz.source === 'device') {
    const answers = await saved();
    if (answers || !online) return answers;
  } else if (!online) {
    return savedIfSameQuestions();
  }

  try {
    if (quiz.source === 'device') {
      const { presentation } = await get<{ presentation: PresentationQuiz }>(
        `/api/quizzes/${quiz.id}/presentation`,
      );
      if (JSON.stringify(presentation) !== JSON.stringify(quiz.presentation)) return null;
    }
    return (await get<{ answers: Answers }>(`/api/quizzes/${quiz.id}/answers`)).answers;
  } catch (error) {
    return quiz.source === 'server' && isUnreachable(error) ? savedIfSameQuestions() : null;
  }
}

/**
 * Why a lesson is "not found". The presentation endpoint says the same for a
 * trashed lesson and for a colleague's lesson that has been withdrawn, so the
 * teacher's own trash is checked before telling them it is there.
 */
export async function lessonGoneMessage(get: Get, lessonId: string): Promise<string> {
  try {
    const { items } = await get<{ items: { kind: string; id: string }[] }>('/api/trash');
    if (items.some((item) => item.kind === 'lesson' && item.id === lessonId)) {
      return 'This lesson is in your trash. Restore it from Trash to teach from it again.';
    }
  } catch {
    // Fall through to the wording that is true either way.
  }
  return 'This lesson is no longer available. If a colleague shared it with you, they have withdrawn it for now.';
}
