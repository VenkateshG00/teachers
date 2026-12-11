/**
 * Unsaved work in the lesson editor: what is saved, in what order, and what
 * happens on leaving.
 */

/**
 * The editor's text, an edit count, and a queue of saves.
 *
 * A save takes the text and the count TOGETHER, when it is asked for. So typing
 * done while it waits or runs is still unsaved afterwards, and is not sent by a
 * save the teacher pressed before typing it.
 */
export function createDraft<T>() {
  let edits = 0;
  let saved = 0;
  let latest: { content: T; edits: number } | null = null;
  let queue: Promise<unknown> = Promise.resolve();

  return {
    edit: (): void => {
      edits += 1;
    },
    /** Called after each render with what is on screen. */
    update: (content: T): void => {
      latest = { content, edits };
    },
    reset: (): void => {
      saved = edits;
    },
    isDirty: (): boolean => edits !== saved,
    /** Resolves once every save already asked for has finished. */
    settle: (): Promise<void> => queue.then(() => undefined),
    /** `send` resolves false on failure; it must not reject. */
    save: (send: (content: T) => Promise<boolean>): Promise<void> => {
      const taken = latest;
      const next = queue.then(async () => {
        if (taken && (await send(taken.content))) saved = Math.max(saved, taken.edits);
      });
      queue = next;
      return next;
    },
  };
}

/**
 * A draft is saved on the way out: the honest answer is "keep both", and a
 * draft reaches nobody. The question is put only when the save did not work.
 *
 * An approved lesson is NEVER saved this way, because it stays approved and the
 * edits (an AI rewrite among them) would reach a class unreviewed. The teacher
 * stays and presses Save, or leaves without saving.
 */
export function lessonLeaveGuard({
  isDirty,
  isApproved,
  settle,
  save,
  confirm,
}: {
  readonly isDirty: () => boolean;
  readonly isApproved: () => boolean;
  readonly settle: () => Promise<void>;
  readonly save: () => Promise<void>;
  readonly confirm: (message: string) => boolean;
}): () => true | Promise<boolean> {
  return () => {
    if (!isDirty()) return true;
    // A save already running may be the approval itself, so wait before judging.
    return settle().then(async () => {
      if (!isDirty()) return true;
      if (isApproved()) {
        return confirm(
          'This lesson is approved, so your changes are not saved for you. Leave without saving them? Choose Cancel to stay, then press Save.',
        );
      }
      await save();
      return !isDirty() || confirm('Your changes could not be saved. Leave and lose them?');
    });
  };
}
