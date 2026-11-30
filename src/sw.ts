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
/**
 * Assets that are cached ON FIRST USE rather than at install.
 *
 * KaTeX is 440 KB — 259 KB of JavaScript and 160 KB of fonts — and most
 * lessons contain no maths at all. Precaching it would make every teacher
 * download it before opening anything, which on a 2G connection is the
 * difference between a usable install and an abandoned one. So it is fetched
 * the first time a maths lesson is opened, and kept from then on.
 *
 * Cache-first, because these filenames are content-hashed (`katex-tZ1cVlMg.js`)
 * or versioned by the build, so a cached copy can never be stale: a new build
 * produces a new name.
 */
const RUNTIME_CACHE = 'lessonwell-runtime-v1';

function isOnDemandAsset(url: URL): boolean {
  return (
    url.origin === self.location.origin &&
    (/^\/assets\/katex-.*\.js$/.test(url.pathname) || url.pathname.startsWith('/fonts/katex/'))
  );
}

self.addEventListener('fetch', (event: FetchEvent) => {
  const { request } = event;

  if (request.method === 'GET') {
    const assetUrl = new URL(request.url);
    /*
     * Checked BEFORE the /api guard below is reached, but it can never match
     * an API path: `isOnDemandAsset` requires /assets/katex-*.js or
     * /fonts/katex/. The service worker must never handle /api (AGENTS.md
     * rule 4), and this does not.
     */
    if (isOnDemandAsset(assetUrl)) {
      event.respondWith(
        (async () => {
          const cache = await caches.open(RUNTIME_CACHE);
          const cached = await cache.match(request);
          if (cached) return cached;
          const response = await fetch(request);
          // Only a complete, successful response is worth keeping; caching an
          // error would make maths permanently broken for that teacher.
          if (response.ok && response.status === 200) {
            await cache.put(request, response.clone());
          }
          return response;
        })(),
      );
      return;
    }
  }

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
