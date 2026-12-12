import { Component } from 'react';
import type { ReactNode } from 'react';

/** The Suspense fallback while the console chunk is fetched. Also main-bundle. */
export function OfficeLoadingScreen(): ReactNode {
  return (
    <div className="auth-screen">
      <div className="auth-card stack">
        <p className="text-muted">Opening the school office&hellip;</p>
      </div>
    </div>
  );
}

/**
 * What to show when the school office cannot be fetched.
 *
 * THE FAILURE THIS CATCHES, because it is not hypothetical. The office is a
 * lazily loaded chunk and it is deliberately NOT precached
 * (scripts/build-sw.mjs), so `import()` can fail for two ordinary reasons:
 *
 *   1. OFFLINE. The service worker's navigation fallback serves the precached
 *      `/index.html` for any path, so an offline visit to `/office/timetable`
 *      boots the app, routes to the office, and then asks the network for a
 *      chunk that is not on the device.
 *   2. A STALE SHELL AFTER A DEPLOY. An installed PWA holds the previous
 *      `index.html` until the new service worker activates. Its chunk names are
 *      content-hashed, so the office chunk it asks for no longer exists on the
 *      origin — a 404 for a file that was there this morning.
 *
 * Without a boundary, React rethrows and the user gets a WHITE SCREEN with
 * nothing in it: no message, no navigation, no way back. The owner's reasonable
 * conclusion would be that the school office is broken.
 *
 * A class component because that is the only thing React offers for this;
 * `componentDidCatch` has no hook equivalent. It deliberately does not retry on
 * its own — a loop of failing fetches on a metered connection is worse than a
 * button — and the reload is a FULL page load, so a stale shell picks up the
 * new index.html on the way.
 */
export class OfficeBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  constructor(props: { children: ReactNode }) {
    super(props);
    this.state = { failed: false };
  }

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }

  override render(): ReactNode {
    if (!this.state.failed) return this.props.children;

    return (
      <div className="auth-screen">
        <div className="auth-card stack">
          <h1>The school office could not be opened</h1>
          <p className="text-muted">
            This part of LessonWell is not saved on this device &mdash; it needs the internet.
            If you are online, the app has been updated since this page was opened; reloading
            will fetch the new version.
          </p>
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => window.location.reload()}
          >
            Reload
          </button>
        </div>
      </div>
    );
  }
}
