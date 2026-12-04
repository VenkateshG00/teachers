/**
 * The school office: its own shell, its own navigation, its own colour.
 *
 * WHY IT IS A SEPARATE SHELL AND NOT A SECTION. The office's work has nothing in
 * common with a teacher's. A teacher opens LessonWell between periods, with
 * chalk in one hand, to see what is next and what is ready; the five teacher
 * destinations are arranged for that. The office sits at a desk and does
 * administration: staff, the timetable, covering an absence, a term report. Those
 * were previously four links in a group called "School" at the bottom of a
 * teacher's sidebar, which made them the least reachable items in the product for
 * the person whose whole job they are.
 *
 * WHY IT IS LOADED LAZILY. These four screens are about 3,750 lines, and every
 * teacher's phone was downloading them in the main bundle to show four links it
 * then hid. `App.tsx` imports this module with `import()`, so a teacher's device
 * never fetches it, and `scripts/build-sw.mjs` keeps its chunk out of the
 * service worker's precache for the same reason. The office works at a desk on
 * wifi; offline administration is not a thing anybody needs.
 *
 * WHAT THAT IS ACTUALLY WORTH: about 61 KB, taking the precached shell from
 * 988.9 to 935.3 KiB. Worth doing and worth stating accurately -- an earlier
 * version of this comment claimed ten times as much, on the strength of a
 * chunking bug that had moved React into this chunk and left the app unable to
 * start offline. Most of these screens' weight is shared with the teacher app
 * and correctly stays in the entry chunk.
 *
 * WHY IT LOOKS DIFFERENT. The owner holds both roles and will have both doors
 * open. A different accent colour answers "which one am I in?" at a glance,
 * before reading a word. It is one block of token overrides in
 * `src/styles/office.css` -- no component knows about it, which is why it costs
 * nothing to maintain.
 *
 * WHAT THIS SHELL DOES NOT DECIDE. Permission. `requireAdmin` in the Worker and
 * the policies in migrations 0014 and 0028 decide that, and in particular an
 * ordinary Administrator cannot read a teacher's lessons, results or class logs
 * -- only the Owner can. Nothing here widens that, and the screens below were
 * already written against it.
 */

import type { ReactNode } from 'react';
import { useAppState } from '../lib/app-state.js';
import { Link, useRoute } from '../lib/router.js';
import { ROLE_LABELS } from '../../shared/constants.js';
import { OFFICE_PREFIX, normalisePath } from '../lib/door.js';
import { AdminScreen } from '../screens/Admin.js';
import { CurriculumScreen } from '../screens/Curriculum.js';
import { AdminTimetableScreen } from '../screens/AdminTimetable.js';
import { SubstituteScreen } from '../screens/Substitute.js';
import { TermReportScreen } from '../screens/TermReport.js';
import { SettingsScreen } from '../screens/Settings.js';

/**
 * The office's destinations, in the order the work happens.
 *
 * Staff first because inviting and suspending is the commonest errand; the
 * timetable second because it is the longest; cover third because it is the
 * urgent one, needed at 8am when somebody telephones in sick.
 *
 * One list for both the sidebar and the phone bar, unlike the teacher app, which
 * needs two because it has more destinations than a phone has slots. Four fits.
 */
const OFFICE_NAV = [
  { to: OFFICE_PREFIX, label: 'Teachers', short: 'Teachers', icon: '◉', exact: true },
  {
    to: `${OFFICE_PREFIX}/classes`,
    label: 'Classes & subjects',
    short: 'Classes',
    icon: '◫',
    exact: false,
  },
  {
    to: `${OFFICE_PREFIX}/timetable`,
    label: 'School timetable',
    short: 'Timetable',
    icon: '▦',
    exact: false,
  },
  {
    to: `${OFFICE_PREFIX}/substitute`,
    label: 'Substitution',
    short: 'Substitute',
    icon: '⇄',
    exact: false,
  },
  {
    to: `${OFFICE_PREFIX}/term-report`,
    label: 'Term report',
    short: 'Report',
    icon: '▥',
    exact: false,
  },
] as const;

export default function OfficeApp(): ReactNode {
  const route = useRoute();
  const { online } = useAppState();

  return (
    <div className="app-shell">
      <a className="skip-link" href="#main">
        Skip to content
      </a>
      <OfficeHeader />
      {!online ? (
        <div className="offline-banner" role="status">
          <span aria-hidden="true">⦸</span>
          You are offline. The office needs the internet — nothing on these screens is saved on
          this device.
        </div>
      ) : null}
      <div className="app-body">
        <OfficeSidebar />
        <main className="app-main" id="main" tabIndex={-1}>
          <OfficeRoutes />
          <OfficeFooterNote path={route.path} />
        </main>
      </div>
      <OfficeTabBar />
      {/*
       * No Chatbot. The assistant answers from a teacher's own week -- their
       * periods, their topics, their class notes -- and the office has none of
       * those. It would have nothing to say and an administrator has no business
       * asking it about somebody else's class.
       */}
    </div>
  );
}

function OfficeHeader(): ReactNode {
  const { me, config } = useAppState();
  const appName = config?.appName ?? 'LessonWell';
  const role = me?.membership.role;

  return (
    <header className="app-header">
      <Link to={OFFICE_PREFIX} className="app-brand" aria-label={`${appName} school office`}>
        <span className="app-brand-mark" aria-hidden="true">
          L
        </span>
        <span>
          {appName}
          {/*
           * Named in the header, not only in the colour. Colour alone is not an
           * accessible way to tell two interfaces apart, and this is the one
           * place where being in the wrong one has consequences.
           */}
          <span className="app-brand-door"> School office</span>
        </span>
      </Link>
      <div className="row">
        {/*
         * Visible words, not an `aria-label` on a bare `<span>`.
         *
         * An aria-label on a span with no role is ignored by much assistive
         * technology, so a screen-reader user heard "Administrator" with no
         * context -- and a sighted user saw one bare word. `signed in as` is
         * short enough for the header and is the sentence it was pretending to
         * be. Hidden below 480px, where the header has no room for it; the role
         * is also on Settings and on More.
         */}
        {role ? (
          <span className="text-sm text-muted header-role">
            Signed in as {ROLE_LABELS[role]}
          </span>
        ) : null}
        {/*
         * Only the Owner teaches. An Administrator has no classes, so offering
         * them "My teaching" would be a door onto a page of empty states -- the
         * "control that cannot work" this codebase keeps having to remove.
         */}
        {role === 'super_admin' ? (
          <Link to="/" className="btn btn-ghost">
            My teaching
          </Link>
        ) : null}
        <Link to={`${OFFICE_PREFIX}/settings`} className="btn btn-ghost">
          Settings
        </Link>
      </div>
    </header>
  );
}

function OfficeSidebar(): ReactNode {
  const route = useRoute();
  return (
    <nav className="app-sidebar" aria-label="School office">
      {OFFICE_NAV.map((item) => (
        <Link
          key={item.to}
          to={item.to}
          className="sidebar-item"
          aria-current={isCurrent(item, route.path) ? 'page' : undefined}
        >
          <span aria-hidden="true">{item.icon}</span>
          {item.label}
        </Link>
      ))}
    </nav>
  );
}

function OfficeTabBar(): ReactNode {
  const route = useRoute();
  return (
    /*
     * Four slots, not five. The office was unreachable on a phone before this:
     * its links lived only in the desktop sidebar, which renders at 900px and
     * up, and the teacher tab bar's five slots held none of them. A principal
     * holding a phone had no route to their own job.
     */
    <nav className="tabbar tabbar-office" aria-label="School office">
      {OFFICE_NAV.map((item) => (
        <Link
          key={item.to}
          to={item.to}
          className="tabbar-item"
          aria-current={isCurrent(item, route.path) ? 'page' : undefined}
        >
          <span className="tabbar-icon" aria-hidden="true">
            {item.icon}
          </span>
          {item.short}
        </Link>
      ))}
    </nav>
  );
}

/** Exact for the index, prefix for the rest — or Staff would light up everywhere. */
function isCurrent(item: { to: string; exact: boolean }, rawPath: string): boolean {
  const path = normalisePath(rawPath);
  return item.exact ? path === item.to : path === item.to || path.startsWith(`${item.to}/`);
}

function OfficeRoutes(): ReactNode {
  const route = useRoute();

  // Normalised, so `/office/` is the office's home and not its 404 page.
  const path = normalisePath(route.path);

  if (path === OFFICE_PREFIX) return <AdminScreen />;
  /*
   * Classes and subjects, behind the office door.
   *
   * Found in review, and it was a day-one dead end. The office exists to enter
   * the school's timetable, and a period needs a class, and a class needs a
   * SHARED subject -- the office's own warning text says so: "The school
   * catalogue is empty... Add one in Classes & subjects first"
   * (AdminTimetable.tsx). But `/curriculum` is a teacher path, so an
   * Administrator following that instruction was redirected straight back to
   * this screen. A newly invited principal could not enter anybody's timetable
   * at all, while being told exactly what to do and prevented from doing it.
   *
   * The same screen, not a copy: `CurriculumScreen` already asks
   * `canAdminister` for the school-catalogue controls (Curriculum.tsx), so it
   * was written for this reader before there was a door to put it behind.
   */
  if (path === `${OFFICE_PREFIX}/classes`) return <CurriculumScreen />;
  if (path === `${OFFICE_PREFIX}/timetable`) return <AdminTimetableScreen />;
  if (path === `${OFFICE_PREFIX}/substitute`) return <SubstituteScreen />;
  if (path === `${OFFICE_PREFIX}/term-report`) return <TermReportScreen />;
  /*
   * The same Settings screen as the teacher app. It is personal settings --
   * name, language, password, your own AI key -- and an administrator has those
   * too. SCHOOL settings live on the Staff screen, where they always did.
   */
  if (path === `${OFFICE_PREFIX}/settings`) return <SettingsScreen />;

  return (
    <div className="stack">
      <h1>Page not found</h1>
      <p className="text-muted">That address does not match anything in the school office.</p>
      <Link to={OFFICE_PREFIX} className="btn btn-primary" style={{ alignSelf: 'flex-start' }}>
        Go to Teachers
      </Link>
    </div>
  );
}

/**
 * The one line an administrator needs about what they cannot see.
 *
 * Not an apology: it is the school's privacy rule, and an administrator being
 * told it plainly is better than their wondering why a teacher's lesson will not
 * open. Shown only on the screens where the question arises.
 */
function OfficeFooterNote({ path }: { path: string }): ReactNode {
  const { me } = useAppState();
  if (me?.membership.role !== 'admin') return null;
  const clean = normalisePath(path);
  if (clean !== `${OFFICE_PREFIX}/substitute` && clean !== `${OFFICE_PREFIX}/term-report`) {
    return null;
  }
  return (
    <p className="office-privacy-note">
      A teacher&rsquo;s lessons, results and class notes are their own. The office can see whether a
      lesson is ready, not what is in it.
    </p>
  );
}
