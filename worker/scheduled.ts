/**
 * The scheduled reminder sweep, plus housekeeping.
 *
 * Correctness requirements from the brief, and how each is met:
 *
 *  - "Respect the school timezone, teaching days, holidays and user preferences."
 *    The sweep reads each workspace's own timezone and teaching days, computes the
 *    local date and time there, and skips a date that is a holiday or a
 *    non-teaching day in `calendar_days`.
 *
 *  - "Handle ... duplicated scheduled runs." A 15-minute cron can overlap or be
 *    retried. `app_claim_reminder` inserts into a table with a unique constraint on
 *    (subscription, date) and returns whether THIS caller won, so exactly one run
 *    sends each reminder however many fire.
 *
 *  - "Handle ... expired subscriptions." A 404 or 410 from the push service
 *    disables the row rather than retrying it forever.
 *
 *  - "Handle ... suspension." A suspended teacher's subscriptions are excluded by
 *    the membership join, so suspension silences reminders as well as access.
 */

import type { Config, Env } from './env.js';
import type { Logger } from './log.js';
import { serviceClient } from './supabase.js';
import type { SupabaseClient } from './supabase.js';
import { zonedParts, minutesOfDay } from '../shared/time.js';
import { sendPushNotification } from './push/vapid.js';
import type { PushResult } from './push/vapid.js';
import { weekdayFromIsoDow } from '../shared/constants.js';
import type { Weekday } from '../shared/constants.js';

/** How close to the requested time a 15-minute cron counts as "now". */
const WINDOW_MINUTES = 15;

/**
 * How many trashed rows one tick will try to purge.
 *
 * The tick runs under `ctx.waitUntil`, so nothing learns whether it finished,
 * and the Workers free plan allows 50 subrequests per REQUEST -- a ceiling the
 * reminder sweep below already spends several of. So the purge is bounded to a
 * batch and deliberately does not loop: whatever is left is still "deleted more
 * than 30 days ago" on the next tick, fifteen minutes later.
 */
const PURGE_BATCH = 50;

/** One row of `app_trash_due`. `storage_paths` is `'{}'` for every kind but a lesson. */
interface TrashDueRow {
  kind: string;
  id: string;
  workspace_id: string;
  storage_paths: string[] | null;
  /**
   * Seven days past the window, which means this row's files could never be
   * confirmed. See the note on `app_trash_due` in migration 0030: Storage does
   * not name back an object that is already absent, and an attachment row whose
   * upload never finished is routine on a weak phone connection -- so without
   * this the row would wait in the purge queue for ever, and the teacher who
   * pressed "Delete permanently" would never see it go.
   */
  force: boolean;
}

/**
 * Which of the requested objects Supabase Storage actually deleted.
 *
 * WHY THIS FUNCTION EXISTS. The bulk `DELETE /storage/v1/object/:bucket` is a
 * BATCH: it answers 200 with a per-object result list, and an object can fail
 * individually inside a successful response. `worker/routes/lessons.ts` only
 * ever inspected `response.ok`, which was tolerable there -- the failure mode
 * was an orphaned file, findable through `GET /api/attachments`. Here the same
 * assumption is destructive in the other direction: treating a 200 as "all
 * files gone" would hard-delete the attachment rows that hold the only paths to
 * those objects, which is precisely the orphan bug the storage call was written
 * to fix, re-created by the code meant to prevent it.
 *
 * So only the paths Storage NAMES back are treated as gone. Returns null when
 * the body cannot be understood at all, which the caller treats as "nothing
 * confirmed" -- a row left in the trash costs a retry, a row purged in error
 * costs the file forever, and those are not comparable.
 */
function confirmedDeletions(body: unknown): Set<string> | null {
  if (!Array.isArray(body)) return null;
  const gone = new Set<string>();
  for (const entry of body) {
    if (typeof entry !== 'object' || entry === null) return null;
    const record = entry as Record<string, unknown>;
    // An entry carrying an error is a per-object failure, not a deletion.
    if (record.error !== undefined && record.error !== null) continue;
    // `name` is what storage-api returns; `Key` is the older shape. Either is
    // the object's path within the bucket, which is what we asked by.
    const name = typeof record.name === 'string' ? record.name
      : typeof record.Key === 'string' ? record.Key
        : null;
    if (name === null) return null;
    gone.add(name);
  }
  return gone;
}

/**
 * The 30-day purge: ask what is due, delete the OBJECTS, then the rows.
 *
 * The order is the whole design (see `supabase/migrations/0030_trash.sql`).
 * Rows first would lose the storage paths and leave unlistable, unreferenced
 * objects on a 1 GB bucket that only grows. Objects first means a failure
 * leaves the row in the trash, so the purge is SELF-HEALING -- no claim table,
 * no retry queue. That is why every uncertain case below simply declines to
 * purge rather than compensating for itself.
 */
async function runTrashPurge(env: Env, log: Logger): Promise<void> {
  const db = serviceClient(env);

  const due = await db.rpc<TrashDueRow[] | null>('app_trash_due', { p_limit: PURGE_BATCH });
  if (!due || due.length === 0) return;

  const paths = due.flatMap((row) => row.storage_paths ?? []);

  // Nothing confirmed yet. With no files to delete this stays empty and every
  // row is eligible, which is the common case: only lessons carry attachments.
  let gone: Set<string> = new Set();

  if (paths.length > 0) {
    /*
     * One Storage request for every file in the batch, matching
     * `worker/routes/lessons.ts`: per-file DELETEs would cost a subrequest each
     * against the 50-per-request ceiling, and this tick also runs the reminder
     * sweep.
     *
     * The service role is required -- Storage has no RLS path for this -- and a
     * failure here is not an error for the feature: the rows stay trashed and
     * the next tick tries again.
     */
    try {
      const response = await fetch(`${env.SUPABASE_URL}/storage/v1/object/attachments`, {
        method: 'DELETE',
        headers: {
          apikey: env.SUPABASE_SERVICE_ROLE_KEY ?? '',
          authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY ?? ''}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ prefixes: paths }),
        signal: AbortSignal.timeout(8000),
      });

      const parsed = response.ok ? confirmedDeletions(await response.json()) : null;
      gone = parsed ?? new Set();

      if (gone.size < paths.length) {
        /*
         * Some object was not confirmed gone. Its row stays in the trash on
         * purpose, and is retried every tick.
         *
         * The honest limit, recorded here because it is invisible otherwise: an
         * object ALREADY absent from the bucket is not named in the response
         * either, so its row can never be confirmed and will be retried
         * forever, consuming part of each batch. It is still only a bounded
         * number of rows at the head of a 50-row batch, and the alternative --
         * assuming absence means success -- is the destructive guess this whole
         * function exists to avoid. This log line is how it surfaces.
         */
        log.warn({
          code: 'trash.files_unconfirmed',
          count: paths.length - gone.size,
          status: response.status,
        });
      }
    } catch (error) {
      log.exception({ code: 'trash.files_unconfirmed', count: paths.length }, error);
    }
  }

  // A row is purgeable only when EVERY one of its files is confirmed gone.
  // Partial success must not destroy the metadata for the surviving objects.
  const purgeable = new Map<string, string[]>();
  let skipped = 0;
  let forced = 0;
  for (const row of due) {
    const unconfirmed = (row.storage_paths ?? []).some((path) => !gone.has(path));
    if (unconfirmed && !row.force) {
      skipped += 1;
      continue;
    }
    if (unconfirmed) {
      /*
       * Past the grace period. Either the objects are already gone or they
       * cannot be reached, and holding the row for ever is the worse failure:
       * the teacher asked for this to be destroyed a month and a week ago.
       * Logged, because a rising count here means uploads are failing silently
       * somewhere upstream.
       */
      forced += 1;
    }
    const ids = purgeable.get(row.kind) ?? [];
    ids.push(row.id);
    purgeable.set(row.kind, ids);
  }

  // One call per kind, because `app_purge_trash` takes a single table's ids.
  // The kind is not logged: `worker/log.ts` has no allowlisted field for it,
  // and an unlisted field is silently dropped.
  let purged = 0;
  for (const [kind, ids] of purgeable) {
    purged += await db.rpc<number>('app_purge_trash', { p_kind: kind, p_ids: ids }) ?? 0;
  }

  log.info({ code: 'trash.purged', count: purged, skipped, failed: forced });
}

interface WorkspaceRow {
  id: string;
  name: string;
  timezone: string;
  teaching_days: Weekday[];
}

interface SubscriptionRow {
  id: string;
  workspace_id: string;
  user_id: string;
  endpoint: string;
  p256dh: string;
  auth: string;
  reminder_time: string;
  enabled: boolean;
}

interface TaskDueRow {
  id: string;
  workspace_id: string;
  owner_id: string;
}

/**
 * Sends one push payload to one device and reconciles `push_subscriptions`
 * with the outcome -- the bookkeeping the morning reminder and the task
 * reminder both need identically, so it is written once rather than twice.
 * Returns the raw result so each caller can still record its own outcome
 * (the morning reminder writes it into `reminder_runs`; the task reminder,
 * with no such table, does not).
 */
async function deliverPush(
  db: SupabaseClient,
  env: Env,
  subscription: Pick<SubscriptionRow, 'id' | 'endpoint' | 'p256dh' | 'auth'>,
  payload: string,
): Promise<PushResult> {
  const result = await sendPushNotification(
    { endpoint: subscription.endpoint, p256dh: subscription.p256dh, auth: subscription.auth },
    payload,
    {
      publicKey: env.VAPID_PUBLIC_KEY!,
      privateKey: env.VAPID_PRIVATE_KEY!,
      subject: env.VAPID_SUBJECT!,
    },
  );

  if (result.ok) {
    await db.update('push_subscriptions', {
      last_success_at: new Date().toISOString(),
      failure_count: 0,
    }, { filters: [['id', 'eq', subscription.id]], select: 'id' });
    return result;
  }

  if (result.expired) {
    // The browser discarded this subscription; stop trying.
    await db.update('push_subscriptions', { enabled: false }, {
      filters: [['id', 'eq', subscription.id]],
      select: 'id',
    });
  } else {
    // A transient failure. The counter need not be exact, so a read-modify-write
    // is fine here, and the subscription is retired after repeated failures
    // rather than retried every morning forever.
    const [row] = await db.select<{ failure_count: number }>('push_subscriptions', {
      select: 'failure_count',
      filters: [['id', 'eq', subscription.id]],
      limit: 1,
    });
    const failures = (row?.failure_count ?? 0) + 1;
    await db.update(
      'push_subscriptions',
      { failure_count: failures, enabled: failures < 10 },
      { filters: [['id', 'eq', subscription.id]], select: 'id' },
    );
  }
  return result;
}

/**
 * Task reminders, one workspace at a time -- called from inside
 * `runReminderSweep`'s workspace loop so it can reuse that loop's
 * already-fetched `activeUsers` set rather than re-querying membership.
 *
 * Unlike the morning reminder, this has no teaching-day or holiday check: a
 * teacher asked to be reminded about one task at one moment, not "on the next
 * teaching day", so it owes no deference to the timetable.
 */
async function runTaskReminderSweep(
  db: SupabaseClient,
  env: Env,
  config: Config,
  log: Logger,
  workspaceId: string,
  activeUsers: Set<string>,
): Promise<{ sent: number; skipped: number; failed: number }> {
  let sent = 0;
  let skipped = 0;
  let failed = 0;

  const due = await db.select<TaskDueRow>('tasks', {
    select: 'id,workspace_id,owner_id',
    filters: [
      ['workspace_id', 'eq', workspaceId],
      ['remind_at', 'lte', new Date().toISOString()],
      ['reminder_sent_at', 'is', null],
      ['completed', 'eq', false],
    ],
    limit: 50,
  });

  for (const task of due) {
    if (!activeUsers.has(task.owner_id)) {
      skipped += 1;
      continue;
    }

    // Exactly one caller claims this task, however many invocations overlap.
    const claimed = await db.rpc<boolean>('app_claim_task_reminder', { p_task: task.id });
    if (!claimed) {
      skipped += 1;
      continue;
    }

    const subscriptions = await db.select<SubscriptionRow>('push_subscriptions', {
      select: 'id,endpoint,p256dh,auth',
      filters: [
        ['workspace_id', 'eq', workspaceId],
        ['user_id', 'eq', task.owner_id],
        ['enabled', 'eq', true],
      ],
      limit: 10,
    });

    let delivered = false;
    if (subscriptions.length > 0) {
      // The payload stays generic for the same reason the morning reminder's
      // does: a push payload sits on a lock screen, where the task's own title
      // does not belong (brief §6, security check 35).
      const payload = JSON.stringify({
        title: config.appName,
        body: 'You asked to be reminded about a task. Open Tasks to see it.',
        url: '/tasks',
        tag: `task-${task.id}`,
      });

      for (const subscription of subscriptions) {
        const result = await deliverPush(db, env, subscription, payload);
        delivered = delivered || result.ok;
      }
    }

    if (delivered) {
      sent += 1;
      continue;
    }

    /*
     * Nothing was actually delivered -- no enabled device, or every send
     * failed -- so the claim above is undone. Leaving `reminder_sent_at` set
     * here would be the lost-forever bug this whole function exists to
     * avoid: a push failure is routine (a cold push service, a device that
     * just uninstalled, a teacher who hasn't granted permission yet), and
     * this is a ONE-SHOT reminder with no other retry path. The only
     * process that could be racing this undo is a second cron invocation,
     * and it cannot be running this same claimed task -- `app_claim_task_reminder`
     * already gave this caller exclusive ownership of it.
     *
     * The honest limit: a task whose owner never has an enabled subscription
     * is retried every tick, forever, with no backoff -- the same batch of 50
     * rows this query can return. Acceptable at one school's worth of tasks;
     * worth revisiting only if `tasks_due_reminder_idx` (migration 0036) ever
     * shows up as large in practice.
     */
    if (subscriptions.length === 0) skipped += 1; else failed += 1;
    await db.update('tasks', { reminder_sent_at: null }, {
      filters: [['id', 'eq', task.id]],
      select: 'id',
    });
  }

  log.info({ note: 'task reminder sweep', count: sent, skipped, failed });
  return { sent, skipped, failed };
}

export async function runReminderSweep(
  env: Env,
  config: Config,
  log: Logger,
): Promise<void> {
  // Housekeeping runs regardless of whether push is configured: expired previews
  // and stale rate-limit rows must not accumulate on a free-tier database.
  try {
    const db = serviceClient(env);
    await db.rpc('app_prune_ephemeral', {});
  } catch (error) {
    log.exception({ note: 'prune failed' }, error);
  }

  /*
   * The 30-day trash purge, in its own try/catch for the same reason the prune
   * has one: this is housekeeping sharing a tick with the reminders, and a
   * teacher must not miss their morning notification because a Storage call
   * timed out. It also runs before the `capabilities.push` return below, so the
   * trash is still emptied on a deployment where push was never configured.
   */
  try {
    await runTrashPurge(env, log);
  } catch (error) {
    log.exception({ code: 'trash.purge_failed' }, error);
  }

  if (!config.capabilities.push) {
    log.debug({ note: 'push not configured, sweep skipped' });
    return;
  }

  const db = serviceClient(env);
  const now = new Date();

  let sent = 0;
  let skipped = 0;
  let failed = 0;

  const workspaces = await db.select<WorkspaceRow>('workspaces', {
    select: 'id,name,timezone,teaching_days',
    limit: 50,
  });

  for (const workspace of workspaces) {
    const here = zonedParts(now, workspace.timezone);
    const weekday = here.weekday;

    // Only ACTIVE members get reminders. A suspended teacher stops receiving them
    // without any separate cleanup step. Computed before either reminder kind,
    // because a task reminder owes no deference to the timetable below and must
    // not be skipped by the morning reminder's own early exits.
    const members = await db.select<{ user_id: string }>('memberships', {
      select: 'user_id',
      filters: [
        ['workspace_id', 'eq', workspace.id],
        ['status', 'eq', 'active'],
      ],
      limit: 200,
    });
    const activeUsers = new Set(members.map((m) => m.user_id));

    // Own try/catch, same reason the trash purge above has one: this shares a
    // tick with every other workspace's morning reminder, and one workspace's
    // malformed subscription or network error must not cost every other
    // workspace theirs.
    try {
      const taskResult = await runTaskReminderSweep(db, env, config, log, workspace.id, activeUsers);
      sent += taskResult.sent;
      skipped += taskResult.skipped;
      failed += taskResult.failed;
    } catch (error) {
      log.exception({ code: 'task_reminder.sweep_failed' }, error);
    }

    // Not a teaching day for this school: nothing else to remind anybody about.
    if (!workspace.teaching_days.includes(weekday)) {
      skipped += 1;
      continue;
    }

    const [holiday] = await db.select<{ kind: string }>('calendar_days', {
      select: 'kind',
      filters: [
        ['workspace_id', 'eq', workspace.id],
        ['date', 'eq', here.date],
      ],
      limit: 1,
    });
    if (holiday && holiday.kind !== 'event') {
      skipped += 1;
      continue;
    }

    const subscriptions = await db.select<SubscriptionRow>('push_subscriptions', {
      select: 'id,workspace_id,user_id,endpoint,p256dh,auth,reminder_time,enabled',
      filters: [
        ['workspace_id', 'eq', workspace.id],
        ['enabled', 'eq', true],
      ],
      limit: 200,
    });
    if (subscriptions.length === 0) continue;

    for (const subscription of subscriptions) {
      if (!activeUsers.has(subscription.user_id)) {
        skipped += 1;
        continue;
      }

      // Due if the local clock has reached the requested time and is still within
      // one cron window of it. A missed window waits for tomorrow rather than
      // firing at an odd hour.
      const target = minutesOfDay(subscription.reminder_time.slice(0, 5));
      const delta = here.minutes - target;
      if (delta < 0 || delta >= WINDOW_MINUTES) {
        skipped += 1;
        continue;
      }

      // Exactly one caller wins this, however many invocations overlap.
      const claimed = await db.rpc<boolean>('app_claim_reminder', {
        p_workspace: workspace.id,
        p_subscription: subscription.id,
        p_run_date: here.date,
      });
      if (!claimed) {
        skipped += 1;
        continue;
      }

      // The notification body is generic. It carries no lesson title, class name
      // or any other content, because a push payload is stored by the browser's
      // push service and shown on a lock screen (brief §6, security check 35).
      const payload = JSON.stringify({
        title: config.appName,
        body: 'Your teaching day is ready. Open Today to see your next period.',
        url: '/',
        tag: `today-${here.date}`,
      });

      const result = await deliverPush(db, env, subscription, payload);

      if (result.ok) {
        sent += 1;
        continue;
      }

      failed += 1;

      // Record the attempt's real outcome, overwriting the optimistic 'sent'.
      // `deliverPush` has already reconciled `push_subscriptions` itself.
      await db.update('reminder_runs', { status: 'failed', detail: `status ${result.status}` }, {
        filters: [
          ['subscription_id', 'eq', subscription.id],
          ['run_date', 'eq', here.date],
        ],
        select: 'id',
      });
    }
  }

  log.info({ note: 'reminder sweep', count: sent, skipped, failed });
}

export { weekdayFromIsoDow };
