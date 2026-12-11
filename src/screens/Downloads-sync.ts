/**
 * Keeping the copies on a device true to the server.
 *
 * Three callers: "Save for offline", a save or approval in either editor, and
 * the Downloads screen when there is signal. Kept apart from the screens so the
 * choices can be tested without a DOM.
 */

import {
  getDownload,
  listDownloads,
  markStale,
  removeDownload,
  removeOfflineQuiz,
  saveForOffline,
} from '../lib/offline.js';
import type { DownloadBundle } from '../lib/offline.js';
import { errorCode, isRefusal, isUnreachable } from './class-mode-sources.js';
import type { Get } from './class-mode-sources.js';
import type { PresentationLesson, PresentationQuiz } from '../../shared/present.js';

interface LessonMeta {
  readonly periodDate: string | null;
}

/** Everything one lesson needs to be taught from with no signal. */
async function fetchBundle(
  get: Get,
  userId: string,
  lessonId: string,
  { periodDate }: LessonMeta,
): Promise<DownloadBundle> {
  const { presentation } = await get<{ presentation: PresentationLesson }>(
    `/api/lessons/${lessonId}/presentation`,
  );
  // Filtered by lesson AND approval in SQL, never picked from a page here.
  const { quizzes } = await get<{ quizzes: { id: string }[] }>(
    `/api/quizzes?scope=mine&lessonId=${lessonId}&status=approved&limit=1`,
  );
  const linked = quizzes[0] ?? null;

  // A withdrawn quiz goes now, whatever happens to the rest of the refresh.
  const held = await getDownload(userId, lessonId);
  if (held?.quizId && held.quizId !== linked?.id) await removeOfflineQuiz(userId, lessonId);

  let quiz: DownloadBundle['quiz'] = null;
  let answers: DownloadBundle['answers'] = null;
  if (linked) {
    // Gone or withdrawn since it was listed: that says nothing about the lesson.
    const quizGone = (error: unknown): boolean =>
      ['not_found', 'quiz_not_approved'].includes(errorCode(error) ?? '');
    try {
      const response = await get<{ title: string; presentation: PresentationQuiz }>(
        `/api/quizzes/${linked.id}/presentation`,
      );
      quiz = { id: linked.id, title: response.title, presentation: response.presentation };
      answers = (
        await get<{ answers: NonNullable<DownloadBundle['answers']> }>(
          `/api/quizzes/${linked.id}/answers`,
        )
      ).answers;
    } catch (error) {
      if (quizGone(error)) {
        quiz = null;
        await removeOfflineQuiz(userId, lessonId);
      } else if (!quiz) {
        throw error;
      }
      // Otherwise only the answers failed, and the copy is then never "ready".
    }
  }

  return {
    lessonId,
    title: presentation.title,
    subjectName: '',
    periodDate,
    presentation,
    quiz,
    answers,
  };
}

/**
 * One write at a time per lesson, in the order asked for, so that an older
 * fetch can neither land over a newer one nor mark it ready again.
 */
const queue = new Map<string, Promise<unknown>>();

function inTurn<T>(userId: string, lessonId: string, job: () => Promise<T>): Promise<T> {
  const key = `${userId}:${lessonId}`;
  const next = (queue.get(key) ?? Promise.resolve()).then(job, job);
  queue.set(key, next);
  return next;
}

/** The teacher's own "Save for offline". An incomplete copy is saved, as not ready. */
export async function saveDownload(
  get: Get,
  userId: string,
  lessonId: string,
  meta: LessonMeta,
): Promise<{ ready: boolean; hasQuiz: boolean }> {
  return inTurn(userId, lessonId, async () => {
    const bundle = await fetchBundle(get, userId, lessonId, meta);
    const ready = await saveForOffline(userId, bundle);
    return { ready, hasQuiz: bundle.quiz !== null };
  });
}

type Synced =
  | { readonly outcome: 'not_held' | 'removed' | 'refreshed' }
  | { readonly outcome: 'failed'; readonly stop: boolean };

async function matchToServer(get: Get, userId: string, lessonId: string): Promise<Synced> {
  const held = await getDownload(userId, lessonId);
  if (!held) return { outcome: 'not_held' };
  try {
    const bundle = await fetchBundle(get, userId, lessonId, held);
    // Nothing is written over a complete copy unless its replacement is too.
    if (bundle.quiz && !bundle.answers) return { outcome: 'failed', stop: false };
    // "Remove download" may have been pressed while this was fetching.
    if (!(await getDownload(userId, lessonId))) return { outcome: 'not_held' };
    return (await saveForOffline(userId, bundle))
      ? { outcome: 'refreshed' }
      : { outcome: 'failed', stop: false };
  } catch (error) {
    if (isRefusal(error)) {
      await removeDownload(userId, lessonId);
      return { outcome: 'removed' };
    }
    return {
      outcome: 'failed',
      stop: isUnreachable(error) || errorCode(error) === 'rate_limited',
    };
  }
}

export function syncDownload(get: Get, userId: string, lessonId: string): Promise<Synced> {
  return inTurn(userId, lessonId, () => matchToServer(get, userId, lessonId));
}

export type Refreshed = 'not_held' | 'removed' | 'refreshed' | 'stale';

/**
 * Called after a lesson or its quiz has changed. The copy stops claiming to be
 * ready BEFORE anything is fetched, so closing the app midway cannot leave an
 * outdated copy marked as ready.
 */
export async function refreshAfterChange(
  get: Get,
  userId: string,
  lessonId: string,
): Promise<Refreshed> {
  await markStale(userId, lessonId);
  const { outcome } = await inTurn(userId, lessonId, async () => {
    // Again in turn: a fetch already queued may have marked the copy ready.
    await markStale(userId, lessonId);
    return matchToServer(get, userId, lessonId);
  });
  return outcome === 'failed' ? 'stale' : outcome;
}

export const REFRESH_MESSAGES: Record<Refreshed, string | null> = {
  not_held: null,
  refreshed: 'The copy saved on this device was updated.',
  removed: 'This lesson is no longer approved, so the copy on this device was removed.',
  stale: 'The copy saved on this device is out of date. Open Downloads when you have signal.',
};

/** Checks held in one visit. The school shares one address and its rate limit. */
const RECONCILE_LIMIT = 25;

/**
 * Brings held copies up to date with changes made elsewhere: a lesson trashed,
 * returned to draft or edited. Incomplete copies first, then the longest
 * unchecked. Stops at the first sign the server cannot be asked.
 */
export async function reconcileDownloads(get: Get, userId: string): Promise<{ removed: string[] }> {
  const entries = (await listDownloads(userId))
    .sort((a, b) => Number(a.ready) - Number(b.ready) || (a.checkedAt ?? 0) - (b.checkedAt ?? 0))
    .slice(0, RECONCILE_LIMIT);

  const removed: string[] = [];
  for (const entry of entries) {
    const result = await syncDownload(get, userId, entry.lessonId);
    if (result.outcome === 'removed') removed.push(entry.title);
    if (result.outcome === 'failed' && result.stop) break;
  }
  return { removed };
}
