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
import { zonedParts, minutesOfDay } from '../shared/time.js';
import { sendPushNotification } from './push/vapid.js';
import { weekdayFromIsoDow } from '../shared/constants.js';
import type { Weekday } from '../shared/constants.js';

/** How close to the requested time a 15-minute cron counts as "now". */
const WINDOW_MINUTES = 15;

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

    // Not a teaching day for this school: nothing to remind anybody about.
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
    const activeUsers = new Set(members.map((m) => m.user_id));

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

      const result = await sendPushNotification(
        {
          endpoint: subscription.endpoint,
          p256dh: subscription.p256dh,
          auth: subscription.auth,
        },
        payload,
        {
          publicKey: env.VAPID_PUBLIC_KEY!,
          privateKey: env.VAPID_PRIVATE_KEY!,
          subject: env.VAPID_SUBJECT!,
        },
      );

      if (result.ok) {
        sent += 1;
        await db.update('push_subscriptions', {
          last_success_at: new Date().toISOString(),
          failure_count: 0,
        }, { filters: [['id', 'eq', subscription.id]], select: 'id' });
        continue;
      }

      failed += 1;

      if (result.expired) {
        // The browser discarded this subscription; stop trying.
        await db.update('push_subscriptions', { enabled: false }, {
          filters: [['id', 'eq', subscription.id]],
          select: 'id',
        });
      } else {
        // A transient failure. The counter need not be exact, so a
        // read-modify-write is fine here, and the subscription is retired after
        // repeated failures rather than retried every morning forever.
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

      // Record the attempt's real outcome, overwriting the optimistic 'sent'.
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
