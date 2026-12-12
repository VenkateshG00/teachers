import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { registerSW } from 'virtual:pwa-register';
import { App } from './App.js';
import { RouterProvider } from './lib/router.js';
import { AppStateProvider } from './lib/app-state.js';
import { ImpersonationBanner } from './components/ImpersonationBanner.js';
import './styles/tokens.css';
import './styles/base.css';
import './styles/app.css';
import './styles/office.css';
import './styles/teacher.css';
import './styles/print.css';

/**
 * Service worker registration.
 *
 * `registerType: 'prompt'` in vite.config.ts means a new build waits rather than
 * taking over. A teacher mid-lesson is not swapped onto a new version; they are
 * told and choose. The prompt is a plain confirm rather than a component because
 * it may fire before React has mounted.
 */

/**
 * True while a lesson is being projected. Read at prompt time rather than
 * captured once, because an update can be reported at any moment and the
 * teacher may have walked into Class Mode since registration.
 */
function isProjecting(): boolean {
  return window.location.pathname.startsWith('/class/');
}

/** The prompt itself, so the deferred case can reuse it word for word. */
function offerRefresh(): void {
  const accepted = window.confirm(
    'LessonWell has been updated. Reload when you are between classes — your downloaded lessons stay on this device.',
  );
  if (accepted) void updateSW(true);
}

const updateSW = registerSW({
  onNeedRefresh() {
    /*
     * Never ask mid-lesson. This fired on a projector in front of a class: a
     * confirm() nobody past the second row can read, and accepting it reloads
     * out of the lesson being taught. The new build already waits, so deferring
     * the question costs nothing.
     *
     * Routing is client-side, so leaving Class Mode does not reload the page
     * and the service worker will not call this again -- hence the slow poll,
     * which picks the prompt back up once the lesson is over. A minute of
     * latency on an update nobody is waiting for is cheaper on a mid-range
     * phone than a listener on every navigation.
     *
     * Still a prompt, never automatic: the reload stays the teacher's choice on
     * every screen.
     */
    if (isProjecting()) {
      const timer = window.setInterval(() => {
        if (isProjecting()) return;
        window.clearInterval(timer);
        offerRefresh();
      }, 60_000);
      return;
    }

    offerRefresh();
  },
  onOfflineReady() {
    // Nothing to announce: the app shell being cached is not news to a teacher.
    // Whether their LESSONS are available offline is shown per lesson instead.
  },
});

const container = document.getElementById('root');
if (!container) throw new Error('Root element missing');

createRoot(container).render(
  <StrictMode>
    <RouterProvider>
      <AppStateProvider>
        <ImpersonationBanner />
        <App />
      </AppStateProvider>
    </RouterProvider>
  </StrictMode>,
);
