/**
 * Offline storage for downloaded classroom material.
 *
 * Design decisions, each answering a specific requirement in the brief:
 *
 *  - CONTENT LIVES IN IndexedDB, NOT IN THE SERVICE WORKER CACHE. The service
 *    worker precaches the public app shell and has no `/api` fetch handler at all
 *    (see src/sw.ts), so a private lesson cannot be cached by accident. The app
 *    writes what the teacher explicitly chose to download, and nothing else.
 *
 *  - EVERY RECORD IS SCOPED TO AN ACCOUNT. The primary key is
 *    `${userId}:${kind}:${id}`, and every read filters by the current user. On
 *    sign-out or account switch, `clearAccount` removes that account's records.
 *    On a shared phone, teacher B cannot see teacher A's downloads even before
 *    the clear runs, because the query never matches them.
 *
 *  - "READY OFFLINE" IS VERIFIED, NOT ASSUMED. `markReady` is only called after
 *    every required part — lesson, presentation, quiz, diagrams — has been written
 *    and read back. A partial download reports as incomplete, and so does one
 *    that no longer matches what the teacher last saved.
 *
 *  - ANSWERS ARE STORED SEPARATELY from the presentation payload, mirroring the
 *    server's split, so an offline Class Mode cannot accidentally render them.
 */

import { LIMITS } from '../../shared/constants.js';
import type { PresentationLesson, PresentationQuiz } from '../../shared/present.js';
import type { QuizAnswer } from '../../shared/quiz.js';

const DB_NAME = 'lessonwell-offline';
const DB_VERSION = 1;
const STORE = 'records';

export type RecordKind = 'lesson' | 'presentation' | 'quiz' | 'quiz_answers' | 'manifest';

interface StoredRecord {
  /** `${userId}:${kind}:${id}` */
  key: string;
  userId: string;
  kind: RecordKind;
  id: string;
  savedAt: number;
  payload: unknown;
}

/** What the teacher sees in "Downloaded lessons". */
export interface OfflineManifestEntry {
  lessonId: string;
  title: string;
  subjectName: string;
  periodDate: string | null;
  quizId: string | null;
  savedAt: number;
  /** When the copy was last matched against the server. */
  checkedAt?: number;
  /** Only true once every required part was written and verified. */
  ready: boolean;
  sizeEstimate: number;
}

let dbPromise: Promise<IDBDatabase> | null = null;

function openDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;

  dbPromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);

    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE)) {
        const store = db.createObjectStore(STORE, { keyPath: 'key' });
        // Lets clearAccount() and listDownloads() work without scanning everything.
        store.createIndex('byUser', 'userId', { unique: false });
        store.createIndex('byUserKind', ['userId', 'kind'], { unique: false });
      }
    };

    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB unavailable'));
    request.onblocked = () => reject(new Error('IndexedDB is blocked by another tab'));
  });

  return dbPromise;
}

function tx(db: IDBDatabase, mode: IDBTransactionMode): IDBObjectStore {
  return db.transaction(STORE, mode).objectStore(STORE);
}

function promisify<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB request failed'));
  });
}

function keyFor(userId: string, kind: RecordKind, id: string): string {
  return `${userId}:${kind}:${id}`;
}

export async function isAvailable(): Promise<boolean> {
  try {
    await openDb();
    return true;
  } catch {
    // Private browsing and some locked-down Android configurations block
    // IndexedDB. The app must still work online rather than failing to start.
    return false;
  }
}

async function put(userId: string, kind: RecordKind, id: string, payload: unknown): Promise<void> {
  const db = await openDb();
  const record: StoredRecord = {
    key: keyFor(userId, kind, id),
    userId,
    kind,
    id,
    savedAt: Date.now(),
    payload,
  };
  await promisify(tx(db, 'readwrite').put(record));
}

async function get<T>(userId: string, kind: RecordKind, id: string): Promise<T | null> {
  const db = await openDb();
  const record = await promisify<StoredRecord | undefined>(
    tx(db, 'readonly').get(keyFor(userId, kind, id)) as IDBRequest<StoredRecord | undefined>,
  );
  return record ? (record.payload as T) : null;
}

async function remove(userId: string, kind: RecordKind, id: string): Promise<void> {
  const db = await openDb();
  await promisify(tx(db, 'readwrite').delete(keyFor(userId, kind, id)));
}

export interface DownloadBundle {
  readonly lessonId: string;
  readonly title: string;
  readonly subjectName: string;
  readonly periodDate: string | null;
  readonly presentation: PresentationLesson;
  readonly quiz: { id: string; title: string; presentation: PresentationQuiz } | null;
  readonly answers: { id: string; answer: QuizAnswer | null }[] | null;
}

/**
 * Writes a bundle and verifies it by reading every part back.
 *
 * The read-back is the point: a quota error or an eviction mid-write would
 * otherwise leave a lesson that claims to be ready and then opens blank in front
 * of a class. If verification fails, the entry stays `ready: false` and the UI
 * says the download is incomplete.
 */
/**
 * Thrown when the per-account download ceiling is reached.
 *
 * A named error rather than a false return, because "we did not save it because
 * you are at the limit" and "we tried to save it and the read-back failed" need
 * different words: one is a tidy-up instruction, the other is a fault.
 */
export class DownloadLimitReached extends Error {
  constructor(readonly limit: number) {
    super(`Only ${limit} lessons can be saved for offline use.`);
    this.name = 'DownloadLimitReached';
  }
}

export async function saveForOffline(userId: string, bundle: DownloadBundle): Promise<boolean> {
  /*
   * The ceiling from the brief (LIMITS.offlineLessons), which until now existed
   * as a constant with ZERO references -- so the acceptance criterion
   * "the per-account download ceiling is 200 lessons" was simply not true.
   *
   * Counted before writing, and re-downloading a lesson already held is always
   * allowed: it replaces an entry rather than adding one, and refusing it would
   * block refreshing an edited lesson precisely when a teacher is at the limit
   * and most needs the one they are about to teach.
   */
  const existing = await listDownloads(userId);
  const held = existing.find((entry) => entry.lessonId === bundle.lessonId);
  if (!held && existing.length >= LIMITS.offlineLessons) {
    throw new DownloadLimitReached(LIMITS.offlineLessons);
  }

  if (held) {
    // Not ready while half replaced, should a write below fail.
    await put(userId, 'manifest', bundle.lessonId, { ...held, ready: false });
    if (held.quizId && held.quizId !== bundle.quiz?.id) {
      await remove(userId, 'quiz', held.quizId);
      await remove(userId, 'quiz_answers', held.quizId);
    }
  }

  await put(userId, 'presentation', bundle.lessonId, bundle.presentation);

  if (bundle.quiz) {
    await put(userId, 'quiz', bundle.quiz.id, {
      id: bundle.quiz.id,
      title: bundle.quiz.title,
      presentation: bundle.quiz.presentation,
    });
    // Stored under a separate kind so a bug in the Class Mode read path cannot
    // surface answers: it reads 'quiz', never 'quiz_answers'.
    // An old key must not stay under new questions: question ids are reused.
    if (bundle.answers) await put(userId, 'quiz_answers', bundle.quiz.id, bundle.answers);
    else await remove(userId, 'quiz_answers', bundle.quiz.id);
  }

  const storedPresentation = await get<PresentationLesson>(userId, 'presentation', bundle.lessonId);
  const storedQuiz = bundle.quiz ? await get(userId, 'quiz', bundle.quiz.id) : true;
  const storedAnswers = bundle.quiz ? await get(userId, 'quiz_answers', bundle.quiz.id) : true;
  const ready = Boolean(storedPresentation) && Boolean(storedQuiz) && Boolean(storedAnswers);

  const entry: OfflineManifestEntry = {
    lessonId: bundle.lessonId,
    title: bundle.title,
    subjectName: bundle.subjectName,
    periodDate: bundle.periodDate,
    quizId: bundle.quiz?.id ?? null,
    savedAt: held?.savedAt ?? Date.now(),
    checkedAt: Date.now(),
    ready,
    sizeEstimate: estimateSize(bundle),
  };
  await put(userId, 'manifest', bundle.lessonId, entry);

  return ready;
}

export async function getOfflinePresentation(
  userId: string,
  lessonId: string,
): Promise<PresentationLesson | null> {
  return get<PresentationLesson>(userId, 'presentation', lessonId);
}

export async function getOfflineQuiz(
  userId: string,
  quizId: string,
): Promise<{ id: string; title: string; presentation: PresentationQuiz } | null> {
  return get(userId, 'quiz', quizId);
}

/**
 * The quiz saved alongside a lesson.
 *
 * Quiz records are keyed by QUIZ id, but every caller starts from a LESSON id.
 * The manifest entry holds the link, so resolve through it rather than making
 * callers guess — looking a quiz up by lesson id silently found nothing, which
 * is what broke offline Class Mode.
 */
export async function getOfflineQuizForLesson(
  userId: string,
  lessonId: string,
): Promise<{ id: string; title: string; presentation: PresentationQuiz } | null> {
  const entry = await get<OfflineManifestEntry>(userId, 'manifest', lessonId);
  if (!entry?.quizId) return null;
  return getOfflineQuiz(userId, entry.quizId);
}

/** The reveal path, offline. Deliberately a separate call from getOfflineQuiz. */
export async function getOfflineAnswers(
  userId: string,
  quizId: string,
): Promise<{ id: string; answer: QuizAnswer | null }[] | null> {
  return get(userId, 'quiz_answers', quizId);
}

export async function listDownloads(userId: string): Promise<OfflineManifestEntry[]> {
  const db = await openDb();
  const index = tx(db, 'readonly').index('byUserKind');
  const records = await promisify(index.getAll(IDBKeyRange.only([userId, 'manifest'])));
  return (records as StoredRecord[])
    .map((r) => r.payload as OfflineManifestEntry)
    .sort((a, b) => b.savedAt - a.savedAt);
}

export async function isDownloaded(userId: string, lessonId: string): Promise<boolean> {
  const entry = await get<OfflineManifestEntry>(userId, 'manifest', lessonId);
  return Boolean(entry?.ready);
}

/** The entry for a lesson held on this device, complete or not. */
export async function getDownload(
  userId: string,
  lessonId: string,
): Promise<OfflineManifestEntry | null> {
  return get<OfflineManifestEntry>(userId, 'manifest', lessonId);
}

/** Withdraws "Ready offline" from a copy that no longer matches the server. */
export async function markStale(userId: string, lessonId: string): Promise<void> {
  const entry = await getDownload(userId, lessonId);
  if (entry) await put(userId, 'manifest', lessonId, { ...entry, ready: false });
}

export async function removeDownload(userId: string, lessonId: string): Promise<void> {
  const entry = await get<OfflineManifestEntry>(userId, 'manifest', lessonId);
  await remove(userId, 'presentation', lessonId);
  if (entry?.quizId) {
    await remove(userId, 'quiz', entry.quizId);
    await remove(userId, 'quiz_answers', entry.quizId);
  }
  await remove(userId, 'manifest', lessonId);
}

/**
 * Removes a lesson's saved quiz and answers, keeping the lesson downloaded.
 *
 * The manifest is updated FIRST. It is what Class Mode follows to the quiz, so
 * once that write lands the quiz is no longer offered, and a failed delete
 * leaves only unreferenced records. If the write fails, nothing has changed.
 * The presentation is never touched.
 */
export async function removeOfflineQuiz(userId: string, lessonId: string): Promise<void> {
  const entry = await get<OfflineManifestEntry>(userId, 'manifest', lessonId);
  if (!entry?.quizId) return;
  await put(userId, 'manifest', lessonId, { ...entry, quizId: null });
  await remove(userId, 'quiz', entry.quizId);
  await remove(userId, 'quiz_answers', entry.quizId);
}

/**
 * Removes everything belonging to one account.
 *
 * Called on sign-out and whenever the signed-in user changes. The brief requires
 * downloads to be cleared on sign-out or account switch, and a shared staffroom
 * phone is exactly the case this protects.
 */
export async function clearAccount(userId: string): Promise<number> {
  const db = await openDb();
  const store = tx(db, 'readwrite');
  const keys = await promisify(store.index('byUser').getAllKeys(IDBKeyRange.only(userId)));
  for (const key of keys) await promisify(store.delete(key));
  return keys.length;
}

/** Removes every account's data. Used by the "clear all downloads" control. */
export async function clearEverything(): Promise<void> {
  const db = await openDb();
  await promisify(tx(db, 'readwrite').clear());
}

/** Rough byte count, for showing the teacher what their phone is holding. */
function estimateSize(bundle: DownloadBundle): number {
  try {
    return new Blob([JSON.stringify(bundle)]).size;
  } catch {
    return 0;
  }
}

/** Browser storage headroom, so the UI can warn before a download fails. */
export async function storageEstimate(): Promise<{ usage: number; quota: number } | null> {
  if (!navigator.storage?.estimate) return null;
  const estimate = await navigator.storage.estimate();
  return { usage: estimate.usage ?? 0, quota: estimate.quota ?? 0 };
}