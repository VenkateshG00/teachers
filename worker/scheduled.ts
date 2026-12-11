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
 *    retried. `app_claim_reminders` inserts into a table with a unique constraint
 *    on (subscription, date) and returns the rows THIS caller won, so exactly one
 *    run sends each reminder however many fire.
 *
 *  - The Workers free plan allows 50 subrequests per invocation. Every request is
 *    counted against `SUBREQUEST_BUDGET`; claims and results are batched; nothing
 *    is claimed unless it can be sent in the same tick, and what does not fit is
 *    picked up by a later one.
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
import { addDays, minutesOfDay, weekdayOf, zonedParts } from '../shared/time.js';
import type { IsoDate } from '../shared/time.js';
import { sendPushNotification } from './push/vapid.js';
import type { PushResult } from './push/vapid.js';
import { weekdayFromIsoDow } from '../shared/constants.js';
import type { Weekday } from '../shared/constants.js';

/**
 * How late a morning reminder may still go out. Several ticks wide, so whatever
 * one tick could not afford is sent by the next; the claim stops repeats.
 */
const GRACE_MINUTES = 90;

const DAY_MINUTES = 24 * 60;

/** The free plan's ceiling is 50 per invocation; two are held back. */
const SUBREQUEST_BUDGET = 48;

/**
 * A ceiling on one tick's sends, set by CPU rather than subrequests. The free
 * plan allows a cron 10 ms, each send's encryption and signing took about 0.6 ms
 * on a Mac, and sends are claimed before they go out, so an invocation killed
 * midway loses what it claimed.
 */
const MAX_PUSHES_PER_TICK = 8;

/** Members, devices, due tasks, calendar, runs already claimed. */
const READS_PER_WORKSPACE = 5;
/** Claim mornings, claim tasks, record results, put failed tasks back. */
const WRITES_PER_WORKSPACE = 4;

interface Budget {
  requests: number;
  pushes: number;
}

/** Every database call is one subrequest. */
function counted(db: SupabaseClient, budget: Budget): SupabaseClient {
  const spend = (): void => {
    budget.requests += 1;
  };
  return {
    select: (table, options) => (spend(), db.select(table, options)),
    insert: (table, rows, options) => (spend(), db.insert(table, rows, options)),
    update: (table, patch, options) => (spend(), db.update(table, patch, options)),
    delete: (table, options) => (spend(), db.delete(table, options)),
    rpc: (fn, args, timeoutMs) => (spend(), db.rpc(fn, args, timeoutMs)),
  };
}

/**
 * How many trashed rows one tick will try to purge.
 *
 * The tick runs under `ctx.waitUntil`, so nothing learns whether it finished,
 * and the Workers free plan allows 50 subrequests per invocation, shared with
 * the reminder sweep below. The purge costs at most six (one read, one Storage
 * call, one purge per kind). So it is bounded to a batch and does not loop: whatever is left is still "deleted more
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
async function runTrashPurge(
  env: Env,
  db: SupabaseClient,
  budget: Budget,
  log: Logger,
): Promise<void> {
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
      budget.requests += 1;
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

interface DeviceRow {
  id: string;
  user_id: string;
  endpoint: string;
  p256dh: string;
  auth: string;
  reminder_time: string;
}

interface TaskDueRow {
  id: string;
  owner_id: string;
}

/** A morning reminder that is due now, and the local date it was due on. */
interface MorningDue {
  device: DeviceRow;
  date: IsoDate;
  lateBy: number;
}

interface TaskDue {
  task: TaskDueRow;
  devices: DeviceRow[];
}

interface Attempt {
  id: string;
  ok: boolean;
  expired: boolean;
  status: number;
  run_date: IsoDate | null;
}

interface Tally {
  sent: number;
  skipped: number;
  failed: number;
}

/** PostgREST's `in.(…)`, for ids that came from the database. */
const inList = (column: string, values: readonly string[]): [string, string, string] => [
  column,
  'raw',
  `in.(${values.join(',')})`,
];

/**
 * Morning reminders whose time has passed by less than the grace period. The
 * difference wraps at midnight, so 23:50 is picked up at 00:00 and counts
 * against the day it was due.
 */
async function morningsDue(
  db: SupabaseClient,
  workspace: WorkspaceRow,
  devices: readonly DeviceRow[],
  now: Date,
): Promise<MorningDue[]> {
  const here = zonedParts(now, workspace.timezone);
  const candidates = devices.flatMap((device): MorningDue[] => {
    const target = minutesOfDay(device.reminder_time.slice(0, 5));
    const lateBy = (here.minutes - target + DAY_MINUTES) % DAY_MINUTES;
    if (!(lateBy < GRACE_MINUTES)) return [];
    const date = target <= here.minutes ? here.date : addDays(here.date, -1);
    // Not a teaching day for this school: nothing to remind anybody about.
    if (!workspace.teaching_days.includes(weekdayOf(date))) return [];
    return [{ device, date, lateBy }];
  });
  if (candidates.length === 0) return [];

  const dates = [...new Set(candidates.map((c) => c.date))];
  const calendar = await db.select<{ date: string; kind: string }>('calendar_days', {
    select: 'date,kind',
    filters: [['workspace_id', 'eq', workspace.id], inList('date', dates)],
  });
  const holidays = new Set(calendar.filter((d) => d.kind !== 'event').map((d) => d.date));
  const open = candidates.filter((c) => !holidays.has(c.date));
  if (open.length === 0) return [];

  const runs = await db.select<{ subscription_id: string; run_date: string }>('reminder_runs', {
    select: 'subscription_id,run_date',
    filters: [['workspace_id', 'eq', workspace.id], inList('run_date', dates)],
    limit: 1000,
  });
  const done = new Set(runs.map((r) => `${r.subscription_id} ${r.run_date}`));
  return open
    .filter((c) => !done.has(`${c.device.id} ${c.date}`))
    .sort((a, b) => b.lateBy - a.lateBy);
}

/**
 * Due tasks whose owner has a device to send to. Others are not even read: they
 * stay unclaimed at no cost, and cannot crowd out the ones that can be sent.
 *
 * Unlike the morning reminder, this has no teaching-day or holiday check: a
 * teacher asked to be reminded about one task at one moment.
 */
async function tasksDue(
  db: SupabaseClient,
  workspaceId: string,
  devices: readonly DeviceRow[],
  now: Date,
): Promise<TaskDue[]> {
  const owners = [...new Set(devices.map((d) => d.user_id))];
  if (owners.length === 0) return [];
  const tasks = await db.select<TaskDueRow>('tasks', {
    select: 'id,owner_id',
    filters: [
      ['workspace_id', 'eq', workspaceId],
      inList('owner_id', owners),
      ['remind_at', 'lte', now.toISOString()],
      ['reminder_sent_at', 'is', null],
      ['completed', 'eq', false],
    ],
    order: 'remind_at.asc',
    limit: MAX_PUSHES_PER_TICK,
  });
  return tasks.map((task) => ({
    task,
    devices: devices.filter((d) => d.user_id === task.owner_id).slice(0, MAX_PUSHES_PER_TICK),
  }));
}

/**
 * Takes from the two queues in turn until the tick's sends are used up, so
 * neither kind can starve the other.
 */
function plan(
  mornings: readonly MorningDue[],
  tasks: readonly TaskDue[],
  room: number,
): { mornings: MorningDue[]; tasks: TaskDue[] } {
  const chosen = { mornings: [] as MorningDue[], tasks: [] as TaskDue[] };
  let left = room;
  for (let i = 0; i < Math.max(mornings.length, tasks.length) && left > 0; i += 1) {
    const task = tasks[i];
    if (task && task.devices.length <= left) {
      chosen.tasks.push(task);
      left -= task.devices.length;
    }
    const morning = mornings[i];
    if (morning && left > 0) {
      chosen.mornings.push(morning);
      left -= 1;
    }
  }
  return chosen;
}

async function sweepWorkspace(
  db: SupabaseClient,
  env: Env,
  config: Config,
  log: Logger,
  budget: Budget,
  workspace: WorkspaceRow,
  now: Date,
): Promise<Tally> {
  const tally: Tally = { sent: 0, skipped: 0, failed: 0 };

  // Only ACTIVE members get reminders. A suspended teacher stops receiving them
  // without any separate cleanup step.
  const members = await db.select<{ user_id: string }>('memberships', {
    select: 'user_id',
    filters: [
      ['workspace_id', 'eq', workspace.id],
      ['status', 'eq', 'active'],
    ],
    limit: 200,
  });
  const active = new Set(members.map((m) => m.user_id));

  const devices = (
    await db.select<DeviceRow>('push_subscriptions', {
      select: 'id,user_id,endpoint,p256dh,auth,reminder_time',
      filters: [
        ['workspace_id', 'eq', workspace.id],
        ['enabled', 'eq', true],
      ],
      limit: 200,
    })
  ).filter((d) => active.has(d.user_id));
  if (devices.length === 0) return tally;

  // Separate try/catch: a fault in one kind must not cost the other.
  let mornings: MorningDue[] = [];
  let tasks: TaskDue[] = [];
  try {
    tasks = await tasksDue(db, workspace.id, devices, now);
  } catch (error) {
    log.exception({ code: 'task_reminder.sweep_failed' }, error);
  }
  try {
    mornings = await morningsDue(db, workspace, devices, now);
  } catch (error) {
    log.exception({ note: 'morning reminder read failed' }, error);
  }

  const room = Math.min(
    MAX_PUSHES_PER_TICK - budget.pushes,
    SUBREQUEST_BUDGET - budget.requests - WRITES_PER_WORKSPACE,
  );
  const chosen = plan(mornings, tasks, room);
  tally.skipped =
    mornings.length + tasks.length - chosen.mornings.length - chosen.tasks.length;

  // Claim only what was planned. Exactly one caller wins each, however many
  // invocations overlap.
  let wonMornings: MorningDue[] = [];
  if (chosen.mornings.length > 0) {
    try {
      const won = new Set(
        await db.rpc<string[]>('app_claim_reminders', {
          p_workspace: workspace.id,
          p_subscriptions: chosen.mornings.map((m) => m.device.id),
          p_run_dates: chosen.mornings.map((m) => m.date),
        }),
      );
      wonMornings = chosen.mornings.filter((m) => won.has(m.device.id));
    } catch (error) {
      log.exception({ note: 'morning reminder claim failed' }, error);
    }
  }

  let wonTasks: TaskDue[] = [];
  if (chosen.tasks.length > 0) {
    try {
      // One guarded UPDATE: it returns only the rows that were still unclaimed.
      const claimed = await db.update<{ id: string }>(
        'tasks',
        { reminder_sent_at: now.toISOString() },
        {
          select: 'id',
          filters: [
            inList('id', chosen.tasks.map((t) => t.task.id)),
            ['reminder_sent_at', 'is', null],
            ['completed', 'eq', false],
            ['remind_at', 'lte', now.toISOString()],
          ],
        },
      );
      const won = new Set(claimed.map((row) => row.id));
      wonTasks = chosen.tasks.filter((t) => won.has(t.task.id));
    } catch (error) {
      log.exception({ code: 'task_reminder.sweep_failed' }, error);
    }
  }

  const attempts: Attempt[] = [];
  const send = async (device: DeviceRow, payload: string, runDate: IsoDate | null) => {
    budget.requests += 1;
    budget.pushes += 1;
    let result: PushResult;
    try {
      result = await sendPushNotification(
        { endpoint: device.endpoint, p256dh: device.p256dh, auth: device.auth },
        payload,
        {
          publicKey: env.VAPID_PUBLIC_KEY!,
          privateKey: env.VAPID_PRIVATE_KEY!,
          subject: env.VAPID_SUBJECT!,
        },
      );
    } catch {
      // A malformed stored key throws. It must not stop everyone after it.
      result = { ok: false, status: 0, expired: false };
    }
    attempts.push({ id: device.id, ...result, run_date: runDate });
    return result.ok;
  };

  // Payloads are generic. They carry no lesson, class or task title, because a
  // push payload is stored by the browser's push service and shown on a lock
  // screen (brief §6, security check 35).
  const unsent: string[] = [];
  for (const { task, devices: targets } of wonTasks) {
    const payload = JSON.stringify({
      title: config.appName,
      body: 'You asked to be reminded about a task. Open Tasks to see it.',
      url: '/tasks',
      tag: `task-${task.id}`,
    });
    let delivered = false;
    for (const device of targets) {
      delivered = (await send(device, payload, null)) || delivered;
    }
    if (delivered) tally.sent += 1;
    else unsent.push(task.id);
  }

  for (const { device, date } of wonMornings) {
    const payload = JSON.stringify({
      title: config.appName,
      body: 'Your teaching day is ready. Open Today to see your next period.',
      url: '/',
      tag: `today-${date}`,
    });
    if (await send(device, payload, date)) tally.sent += 1;
    else tally.failed += 1;
  }
  tally.failed += unsent.length;

  // A task reminder fires once ever, so one that reached nobody is put back for
  // a later tick. Repeated failures retire the device, which ends the retries.
  if (unsent.length > 0) {
    try {
      await db.update('tasks', { reminder_sent_at: null }, {
        filters: [inList('id', unsent)],
        select: 'id',
      });
    } catch (error) {
      log.exception({ code: 'task_reminder.sweep_failed' }, error);
    }
  }

  if (attempts.length > 0) {
    await db.rpc('app_record_push_results', { p_results: attempts });
  }

  return tally;
}

export async function runReminderSweep(
  env: Env,
  config: Config,
  log: Logger,
): Promise<void> {
  const budget: Budget = { requests: 0, pushes: 0 };

  // Housekeeping runs regardless of whether push is configured: expired previews
  // and stale rate-limit rows must not accumulate on a free-tier database.
  try {
    await counted(serviceClient(env), budget).rpc('app_prune_ephemeral', {});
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
    await runTrashPurge(env, counted(serviceClient(env), budget), budget, log);
  } catch (error) {
    log.exception({ code: 'trash.purge_failed' }, error);
  }

  if (!config.capabilities.push) {
    log.debug({ note: 'push not configured, sweep skipped' });
    return;
  }

  const db = counted(serviceClient(env), budget);
  const now = new Date();
  const total: Tally = { sent: 0, skipped: 0, failed: 0 };

  const workspaces = await db.select<WorkspaceRow>('workspaces', {
    select: 'id,name,timezone,teaching_days',
    limit: 50,
  });

  for (const workspace of workspaces) {
    // Stop before starting a workspace that could not be finished.
    const needed = READS_PER_WORKSPACE + WRITES_PER_WORKSPACE + 1;
    if (SUBREQUEST_BUDGET - budget.requests < needed || budget.pushes >= MAX_PUSHES_PER_TICK) break;

    try {
      const tally = await sweepWorkspace(db, env, config, log, budget, workspace, now);
      total.sent += tally.sent;
      total.skipped += tally.skipped;
      total.failed += tally.failed;
    } catch (error) {
      log.exception({ note: 'workspace reminder sweep failed' }, error);
    }
  }

  log.info({ note: 'reminder sweep', count: total.sent, skipped: total.skipped, failed: total.failed });
}

export { weekdayFromIsoDow };
