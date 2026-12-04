/**
 * A teacher who arrived at the school office.
 *
 * WHY THIS IS NOT IN `src/office/`. It would then live in the lazily loaded
 * console chunk, so a teacher who typed `/office` -- or followed a stale link,
 * or let a phone autocomplete it -- would download the whole administration
 * interface in order to be told they do not need it. The message belongs in the
 * main bundle with the door that produced it.
 *
 * WHY IT IS NOT A 403 OR AN EMPTY CONSOLE. Those are what the code does if
 * nobody decides. An empty console fires a dozen requests that all come back
 * 403, renders a page of blank panels, and tells a teacher nothing; a bare
 * refusal reads like a rejected password and sends them to reset it. Neither is
 * a failure of security -- the server refuses either way -- both are a failure
 * to say the one useful sentence.
 *
 * WHY IT IS ONLY SHOWN AFTER SIGNING IN. The sign-in screen is written so that
 * it cannot be used to find out who works at the school (SignIn.tsx, security
 * check 24). An office door that said "no administrator by that address" before
 * authenticating would be worse than the enumeration that was already avoided:
 * it would leak the role as well as the account. So this appears only to someone
 * who has already proved they hold the account, about their own role.
 */

import { Component } from 'react';
import type { ReactNode } from 'react';
import { useAppState } from '../lib/app-state.js';
import { Button } from '../components/ui.js';
import { Link } from '../lib/router.js';

export function WrongDoorScreen(): ReactNode {
  const { me, signOut } = useAppState();

  /*
   * THE WORDING, which went through a review for three reasons worth keeping.
   *
   * 1. It no longer says "the staff who run the school". In an Indian school a
   *    teacher IS staff -- the staff room is the teachers' room -- so telling a
   *    teacher that a page is for "the staff who run the school" reads as a
   *    small demotion. "The office" is what everybody in the building already
   *    calls it.
   * 2. It no longer says "nothing is wrong with your account". That sentence
   *    plants the doubt it denies: at 8:50am the part a teacher half-reads is
   *    "...wrong with your account". Naming the harmless cause does the
   *    reassuring instead.
   * 3. Sign out is a small text link, not a button beside the way out. A
   *    teacher who suspects the wrong account will press it, and then need a
   *    password they may not remember, or an email, and miss the bell.
   */
  return (
    <div className="auth-screen">
      <div className="auth-card stack">
        <h1>Your classes are on the other page</h1>
        <p className="text-muted">
          You have opened the school office &mdash; this is where the office keeps staff records
          and the school timetable. Your classes, lessons and materials are all where you left
          them.
        </p>
        <Link to="/" className="btn btn-primary" style={{ alignSelf: 'stretch' }}>
          Take me to my classes
        </Link>
        <p className="text-sm text-muted">
          Signed in as {me?.user.displayName || me?.user.email}
          {' · '}
          <Button variant="ghost" size="sm" onClick={() => void signOut()}>
            Sign out
          </Button>
        </p>
      </div>
    </div>
  );
}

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
          <a className="btn btn-ghost" href="/">
            Go to my classes
          </a>
        </div>
      </div>
    );
  }
}
