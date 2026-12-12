/**
 * Taking this device's push subscription away from an account that is leaving.
 *
 * A subscription belongs to the browser, not to the session: signing out did
 * nothing to it, so on a shared phone the previous teacher's reminders kept
 * arriving for whoever picked it up next.
 *
 * Uses fetch and an explicit token rather than api.ts, because on an account
 * switch the row to delete belongs to the session that has just been replaced.
 */

import { withRequestTimeout } from './request-timeout.js';

export async function deviceSubscription(): Promise<PushSubscription | null> {
  try {
    if (!('serviceWorker' in navigator)) return null;
    // Not `.ready`, which never settles where no worker was registered, and
    // would leave the teacher unable to sign out.
    const registration = await navigator.serviceWorker.getRegistration();
    return (await registration?.pushManager?.getSubscription()) ?? null;
  } catch {
    return null;
  }
}

/**
 * Best effort, and never throws: nothing here may stop a sign-out.
 *
 * The local unsubscribe comes first because it needs no connection. If the row
 * cannot be deleted, the push service reports the endpoint gone and the
 * scheduled sweep disables it.
 */
export async function releaseSubscription(
  subscription: PushSubscription | null,
  accessToken: string | null,
): Promise<void> {
  if (!subscription) return;
  try {
    await subscription.unsubscribe();
  } catch {
    // The server row is still worth deleting.
  }
  if (!accessToken) return;
  try {
    await withRequestTimeout(5_000, (signal) =>
      fetch(`/api/push/subscribe?endpoint=${encodeURIComponent(subscription.endpoint)}`, {
        method: 'DELETE',
        headers: { authorization: `Bearer ${accessToken}` },
        credentials: 'omit',
        signal,
      }),
    );
  } catch {
    // Offline. See above.
  }
}
