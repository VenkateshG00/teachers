import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { registerSW } from 'virtual:pwa-register';
import { App } from './App.js';
import { RouterProvider } from './lib/router.js';
import { AppStateProvider } from './lib/app-state.js';
import './styles/tokens.css';
import './styles/base.css';
import './styles/app.css';
import './styles/office.css';
import './styles/print.css';

/**
 * Service worker registration.
 *
 * `registerType: 'prompt'` in vite.config.ts means a new build waits rather than
 * taking over. A teacher mid-lesson is not swapped onto a new version; they are
 * told and choose. The prompt is a plain confirm rather than a component because
 * it may fire before React has mounted.
 */
const updateSW = registerSW({
  onNeedRefresh() {
    const accepted = window.confirm(
      'A new version of LessonWell is ready. Reload now to use it?',
    );
    if (accepted) void updateSW(true);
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
        <App />
      </AppStateProvider>
    </RouterProvider>
  </StrictMode>,
);
