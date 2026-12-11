/** Which reminder row, if any, belongs to the browser being looked at. */

export function thisDevice<T extends { endpoint: string }>(
  subscriptions: readonly T[],
  endpoint: string | undefined,
): T | undefined {
  return subscriptions.find((row) => row.endpoint === endpoint);
}

/** This browser's push endpoint, or undefined when it has never subscribed. */
export async function currentEndpoint(): Promise<string | undefined> {
  if (!('serviceWorker' in navigator)) return undefined;
  // `getRegistration`, not `ready`: with no service worker, `ready` never settles.
  const registration = await navigator.serviceWorker.getRegistration();
  return (await registration?.pushManager?.getSubscription())?.endpoint;
}
