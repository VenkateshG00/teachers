/**
 * Where the two lesson print views take their content from. Neither may use,
 * or leave behind, a device copy of a lesson the server has refused.
 */

import { getOfflinePresentation, removeDownload } from '../lib/offline.js';
import { isRefusal, lessonGoneMessage, errorCode } from './class-mode-sources.js';
import type { Get } from './class-mode-sources.js';
import type { PresentationLesson } from '../../shared/present.js';

type Loaded<T> =
  | { readonly kind: 'lesson'; readonly lesson: T }
  | { readonly kind: 'error'; readonly message: string };

interface Request {
  readonly get: Get;
  readonly userId: string;
  readonly lessonId: string;
}

/** Drops the download and says why. */
async function refused(error: unknown, { get, userId, lessonId }: Request): Promise<string> {
  await removeDownload(userId, lessonId).catch(() => undefined);
  return errorCode(error) === 'not_found'
    ? lessonGoneMessage(get, lessonId)
    : (error as Error).message;
}

const savedCopy = ({ userId, lessonId }: Request): Promise<PresentationLesson | null> =>
  getOfflinePresentation(userId, lessonId).catch(() => null);

export async function loadWorksheet(request: Request): Promise<Loaded<PresentationLesson>> {
  try {
    const { presentation } = await request.get<{ presentation: PresentationLesson }>(
      `/api/lessons/${request.lessonId}/presentation`,
    );
    return { kind: 'lesson', lesson: presentation };
  } catch (error) {
    if (isRefusal(error)) return { kind: 'error', message: await refused(error, request) };
    const cached = await savedCopy(request);
    return cached
      ? { kind: 'lesson', lesson: cached }
      : { kind: 'error', message: 'Could not load this worksheet.' };
  }
}

/** The teacher's full plan, which is never kept on the device. */
export async function loadPrintableLesson<T>(request: Request): Promise<Loaded<T>> {
  try {
    const { lesson } = await request.get<{ lesson: T }>(`/api/lessons/${request.lessonId}`);
    return { kind: 'lesson', lesson };
  } catch (error) {
    if (isRefusal(error)) return { kind: 'error', message: await refused(error, request) };
    return {
      kind: 'error',
      message: (await savedCopy(request))
        ? 'This lesson is saved for offline use, but only the pupil-facing part. Connect to print the full plan.'
        : 'Could not load this lesson.',
    };
  }
}
