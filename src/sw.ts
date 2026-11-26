/// <reference lib="webworker" />
/**
 * The service worker.
 *
 * Its job is narrow on purpose: precache the PUBLIC app shell so the PWA opens
 * without a connection, and nothing else.
 *
 * What it deliberately does NOT do, and why:
 *
 *  - It has NO fetch handler for `/api`. Authenticated responses are never cached,
 *    so a lesson, a quiz answer or a teacher's name cannot end up in the HTTP cache
 *    where a later user of a shared device could read it. This is why the build
 *    uses `injectManifest` rather than `generateSW`: a declarative runtime-caching
 *    rule is one regex away from catching a private route.
 *
 *  - It does NOT store lesson content. That lives in account-scoped IndexedDB,
 *    written by the app only when the teacher taps Save for offline.
 *
 *  - It does NOT cache cross-origin requests, including Supabase.
 *
 * The result is that the only thing in the Cache Storage API is the same bundle any
 * anonymous visitor would be served.
 */

import { precacheAndRoute, cleanupOutdatedCaches } from 'workbox-precaching';

declare const self: ServiceWorkerGlobalScope & {
  __WB_MANIFEST: { url: string; revision: string | null }[];
};

// The build injects the shell manifest here.
precacheAndRoute(self.__WB_MANIFEST);
cleanupOutdatedCaches();

/**
 * Update flow. The worker waits rather than activating immediately, so a teacher
 * is never swapped onto a new build mid-lesson. The app shows a "new version"
 * prompt and posts SKIP_WAITING when they accept.
 */
self.addEventListener('message', (event: ExtendableMessageEvent) => {
  if ((event.data as { type?: string } | null)?.type === 'SKIP_WAITING') {
    void self.skipWaiting();
  }
});

self.addEventListener('activate', (event: ExtendableEvent) => {
  event.waitUntil(self.clients.claim());
});

/**
 * Navigation fallback.
 *
 * A deep link such as /planner while offline must still open the app shell; the
 * client router then renders from IndexedDB. Only same-origin navigations are
 * handled, and only as a fallback when the network fails.
 */
self.addEventListener('fetch', (event: FetchEvent) => {
  const { request } = event;

  if (request.mode !== 'navigate') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  // API routes are never served from the cache, even for a navigation.
  if (url.pathname.startsWith('/api/')) return;

  event.respondWith(
    (async () => {
      try {
        return await fetch(request);
      } catch {
        const cache = await caches.open('workbox-precache-v2-' + self.registration.scope);
        const cached =
          (await cache.match('/index.html')) ?? (await caches.match('/index.html'));
        return cached ?? new Response('Offline', { status: 503, statusText: 'Offline' });
      }
    })(),
  );
});

/**
 * Push notifications.
 *
 * The payload is generic by design — the Worker sends no lesson title or class
 * name — so nothing sensitive appears on a lock screen.
 */
self.addEventListener('push', (event: PushEvent) => {
  if (!event.data) return;

  let payload: { title?: string; body?: string; url?: string; tag?: string };
  try {
    payload = event.data.json() as typeof payload;
  } catch {
    return;
  }

  event.waitUntil(
    self.registration.showNotification(payload.title ?? 'LessonWell', {
      body: payload.body ?? 'Open Today to see your next period.',
      icon: '/icons/icon-192.png',
      badge: '/icons/icon-192.png',
      tag: payload.tag ?? 'lessonwell',
      data: { url: payload.url ?? '/' },
    }),
  );
});

self.addEventListener('notificationclick', (event: NotificationEvent) => {
  event.notification.close();
  const target = (event.notification.data as { url?: string } | null)?.url ?? '/';

  event.waitUntil(
    (async () => {
      const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      // Focus an open tab rather than opening a second copy of the app.
      for (const client of clients) {
        if (new URL(client.url).origin === self.location.origin) {
          await client.focus();
          if ('navigate' in client) await client.navigate(target);
          return;
        }
      }
      await self.clients.openWindow(target);
    })(),
  );
});
