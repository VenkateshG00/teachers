/**
 * The door chooser, and the teacher app's shell and route table.
 *
 * TWO DOORS. LessonWell has two interfaces on one origin: this one, for a
 * teacher, at `/`; and the school office at `/office`, which lives in
 * `src/office/OfficeApp.tsx` and is imported lazily below. `src/lib/door.ts`
 * explains what a door is and -- more importantly -- what it is not: it decides
 * which interface is DRAWN and nothing about permission, which stays with
 * `requireAdmin` in the Worker and with row-level security.
 *
 * Navigation priority follows the brief: Today, Planner, Assistant, Resources
 * and Review are the five primary destinations. Everything administrative has
 * moved out of this file and behind the other door, where it is the whole
 * interface rather than a group at the bottom of a sidebar a phone never shows.
 */

import { Suspense, lazy, useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import type { Door } from './lib/door.js';
import { useAppState } from './lib/app-state.js';
import { zonedParts, partOfDay } from '../shared/time.js';
import { currentWeather } from './lib/weather.js';
import type { CurrentWeather } from './lib/weather.js';
import { matchPath, useRoute, Link, useNavigate } from './lib/router.js';
import { Loading, Callout, Button } from './components/ui.js';
import { SignInScreen } from './screens/SignIn.js';
import { OnboardingScreen } from './screens/Onboarding.js';
import { NewPasswordScreen } from './screens/NewPassword.js';
import { AuthLinkScreen } from './screens/AuthLink.js';
import { TodayScreen } from './screens/Today.js';
import { PlannerScreen } from './screens/Planner.js';
import { AssistantScreen } from './screens/Assistant.js';
import { LessonEditorScreen } from './screens/LessonEditor.js';
import { ClassModeScreen } from './screens/ClassMode.js';
import { ResourcesScreen } from './screens/Resources.js';
import { ReviewScreen } from './screens/Review.js';
import { AfterClassScreen } from './screens/AfterClass.js';
import { TasksScreen } from './screens/Tasks.js';
import { DownloadsScreen } from './screens/Downloads.js';
import { SettingsScreen } from './screens/Settings.js';
import { WorksheetPrintScreen } from './screens/WorksheetPrint.js';
import { LessonPrintScreen } from './screens/LessonPrint.js';
import { AnswerKeyPrintScreen } from './screens/AnswerKeyPrint.js';
import { SyllabusScreen } from './screens/Syllabus.js';
import { CurriculumScreen } from './screens/Curriculum.js';
import { LessonsScreen } from './screens/Lessons.js';
import { QuizzesScreen } from './screens/Quizzes.js';
import { QuizEditorScreen } from './screens/QuizEditor.js';
import { ClassHistoryScreen } from './screens/ClassHistory.js';
import { MoreScreen } from './screens/More.js';
import { TrashScreen } from './screens/Trash.js';
import { HelpScreen } from './screens/Help.js';
import { Chatbot } from './components/Chatbot.js';
import { OfficeBoundary, OfficeLoadingScreen } from './screens/OfficeBoundary.js';
import {
  destinationFor,
  doorFor,
  redirectForLegacyAdminPath,
} from './lib/door.js';

/**
 * The console, fetched only when somebody opens its door.
 *
 * The four administration screens are about 3,750 lines that every teacher's
 * phone was downloading in the main bundle in order to show four links it then
 * hid. `vite.config.ts` names this chunk `office` -- a rename only, never a
 * relocation, for reasons that file explains at length -- and
 * scripts/build-sw.mjs keeps it out of the precache, so a teacher's install
 * does not carry it either. Worth ~61 KB of the precached shell.
 */
const OfficeApp = lazy(() => import('./office/OfficeApp.js'));

/** The desktop sidebar's top group. */
const PRIMARY_NAV = [
  { to: '/', label: 'Today', icon: '◉' },
  { to: '/planner', label: 'Planner', icon: '▦' },
  { to: '/assistant', label: 'Assistant', icon: '✎' },
  { to: '/resources', label: 'Resources', icon: '▤' },
  { to: '/review', label: 'Review', icon: '◪' },
] as const;

/**
 * The phone tab bar, which is NOT the same list.
 *
 * The sidebar only renders at 900px and up, so every screen that lived only
 * there — After class, Tasks, Downloads, Syllabus, Administration — was
 * unreachable on a phone. After class matters most: a teacher who teaches from
 * the blackboard rather than the projector had no route to it at all, and the
 * whole Review feature is built on what that screen records.
 *
 * Five slots is the most that fits a small screen without the labels
 * truncating, so the fifth is "More" and everything else lives behind it.
 * Resources moves there because it is the one a teacher visits least often
 * mid-lesson.
 */
const TAB_NAV = [
  { to: '/', label: 'Today', icon: '◉' },
  { to: '/planner', label: 'Planner', icon: '▦' },
  { to: '/assistant', label: 'Assistant', icon: '✎' },
  { to: '/after-class', label: 'After class', icon: '✓' },
  { to: '/more', label: 'More', icon: '⋯' },
] as const;

export function App(): ReactNode {
  const { phase, errorMessage, refresh, online, me } = useAppState();
  const route = useRoute();
  const navigate = useNavigate();
  const role = me?.membership.role;

  /*
   * `/admin/...` keeps working, as `/office/...`.
   *
   * That address is in the owner's bookmarks, in docs/UX_FLOWS.md and in every
   * screenshot taken before today. Breaking it to tidy a prefix would be the
   * kind of change that costs somebody an afternoon and gains nothing. The
   * query string is carried over, so a saved deep link to one teacher's
   * timetable still opens that teacher's timetable.
   */
  const legacyRedirect = redirectForLegacyAdminPath(route.path);
  useEffect(() => {
    if (legacyRedirect) {
      navigate(`${legacyRedirect}${window.location.search}`, { replace: true });
    }
  }, [legacyRedirect, navigate]);

  /*
   * The door, on the root element.
   *
   * On `<html>` and not on a wrapper for two reasons: the suspended and
   * error screens render OUTSIDE `.app-shell`, and they have to be the office's
   * colour too or the office door would turn blue only after signing in; and an
   * extra wrapper div would break the `min-height: 100%` chain the shell
   * depends on. `src/styles/office.css` hangs the whole palette off this one
   * attribute, in the same way `.class-mode` already overrides tokens for a
   * projector.
   */

  const destination = destinationFor(route.path, role);

  /*
   * Derived from the DESTINATION, not the path.
   *
   * An Owner or Administrator arriving at `/` is on a teacher path for the one frame
   * before the redirect lands. Using the resolved destination avoids a flash
   * of teaching colours on the way to the office.
   */
  const genericSignIn = phase === 'signed_out';
  const shownDoor: Door = destination.kind === 'redirect' ? doorFor(destination.to)
    : destination.kind === 'office' ? 'office' : 'teacher';
  useEffect(() => {
    document.documentElement.dataset.door =
      genericSignIn || destination.kind === 'doorless' ? 'teacher' : shownDoor;
    /*
     * Match the browser chrome to each workspace's primary accent. Full-screen
     * routes keep the original theme with their existing presentation styles.
     */
    document
      .querySelector('meta[name="theme-color"]')
      ?.setAttribute('content', genericSignIn ? '#eef5fb' : destination.kind === 'doorless' ? '#1f5f4f'
        : shownDoor === 'office' ? '#4c5b86' : '#255e7c');
  }, [destination.kind, genericSignIn, shownDoor]);
  const redirectTo =
    !legacyRedirect && (phase === 'ready' || phase === 'needs_onboarding') &&
    destination.kind === 'redirect'
      ? destination.to
      : null;
  useEffect(() => {
    if (redirectTo) navigate(redirectTo, { replace: true });
  }, [redirectTo, navigate]);

  if (phase === 'loading') {
    return (
      <div className="auth-screen">
        <Loading label="Starting LessonWell" />
      </div>
    );
  }

  if (phase === 'unconfigured') {
    return (
      <div className="auth-screen">
        <div className="auth-card stack">
          <h1>LessonWell is not connected yet</h1>
          <Callout tone="warning">
            This deployment has no database configured. An administrator needs to set
            <code> SUPABASE_URL </code> and <code> SUPABASE_ANON_KEY </code> as Worker secrets.
            See <code>docs/DEPLOYMENT.md</code>.
          </Callout>
        </div>
      </div>
    );
  }

  if (phase === 'error') {
    return (
      <div className="auth-screen">
        <div className="auth-card stack">
          <h1>LessonWell could not start</h1>
          <Callout tone="danger">{errorMessage ?? 'Something went wrong.'}</Callout>
          <Button variant="primary" onClick={() => void refresh()}>
            Try again
          </Button>
        </div>
      </div>
    );
  }

  if (phase === 'auth_link') return <AuthLinkScreen />;

  /*
   * Class Mode and the print views, BEFORE the redirect.
   *
   * This ordering is the fix for the "Open for the substitute" bug recorded in
   * src/lib/door.ts: these three paths have no door, and an administrator
   * reaching them is doing their job, not wandering into the teacher app.
   * Decided here rather than in `Routes()` because `Routes()` is inside the
   * teacher shell, and the redirect used to return thirty lines above it.
   */
  if (destination.kind === 'doorless' && me) {
    const inClass = matchPath('/class/:lessonId', route.path);
    if (inClass) return <ClassModeScreen lessonId={inClass.lessonId!} />;
  }

  /*
   * No server: Class Mode above, and otherwise Downloads, whatever the address.
   * Every other screen is server data and would be empty or look current.
   */
  if (phase === 'offline') return <OfflineShell />;

  if (destination.kind === 'doorless' && me) {
    const printLesson = matchPath('/print/lesson/:lessonId', route.path);
    if (printLesson) return <LessonPrintScreen lessonId={printLesson.lessonId!} />;
    const printWorksheet = matchPath('/print/worksheet/:lessonId', route.path);
    if (printWorksheet) return <WorksheetPrintScreen lessonId={printWorksheet.lessonId!} />;
  }

  if (legacyRedirect || redirectTo) {
    return (
      <div className="auth-screen">
        <Loading label="Opening your workspace" />
      </div>
    );
  }

  if (phase === 'signed_out') return <SignInScreen />;

  if (phase === 'suspended') {
    return (
      <div className="auth-screen">
        <div className="auth-card stack">
          <h1>Your account is suspended</h1>
          <Callout tone="warning">
            Your access to this school workspace has been paused. Please contact your school
            administrator. Lessons downloaded to this device cannot be opened while the account
            is suspended.
          </Callout>
          <SignOutButton />
        </div>
      </div>
    );
  }

  if (phase === 'not_a_member') {
    return (
      <div className="auth-screen">
        <div className="auth-card stack">
          <h1>No workspace found</h1>
          <Callout tone="warning">
            This account is not a member of a school workspace. Ask your administrator to invite
            this address.
          </Callout>
          <SignOutButton />
        </div>
      </div>
    );
  }

  if (phase === 'needs_new_password') return <NewPasswordScreen />;

  if (phase === 'needs_onboarding') return <OnboardingScreen />;

  /*
   * The other door.
   *
   * The role check here is what stops a teacher being shown a console whose
   * every request returns 403 -- it is a courtesy, not the control. The control
   * is `requireAdmin` in worker/auth.ts and the policies in migrations 0014 and
   * 0028, which is why this can be a plain `if` rather than something more
   * elaborate.
   */
  if (destination.kind === 'office') {
    return (
      /*
       * The boundary is OUTSIDE Suspense on purpose: a chunk that fails to load
       * throws from the lazy component, and a boundary inside the Suspense tree
       * would never see it. See OfficeBoundary for the two ordinary ways this
       * fetch fails — offline, and a stale shell after a deploy.
       */
      <OfficeBoundary>
        <Suspense fallback={<OfficeLoadingScreen />}>
          <OfficeApp />
        </Suspense>
      </OfficeBoundary>
    );
  }

  /*
   * The teacher's answer key: full screen like the other print views, but NOT
   * one of the doorless paths in lib/door.ts. It is the teacher's own sheet,
   * linked only from the quiz editor, so it sits behind every check above. The
   * server decides whose answers may be read.
   */
  const printAnswers = matchPath('/print/answers/:quizId', route.path);
  if (printAnswers) return <AnswerKeyPrintScreen quizId={printAnswers.quizId!} />;

  return (
    <div className="app-shell teacher-shell">
      <a className="skip-link" href="#main">
        Skip to content
      </a>
      <AppHeader />
      {!online ? (
        <div className="offline-banner" role="status">
          <span aria-hidden="true">⦸</span>
          You are offline. Downloaded lessons and quizzes still open; anything that needs the
          internet is marked.
        </div>
      ) : null}
      <div className="app-body">
        <Sidebar />
        <main className="app-main" id="main" tabIndex={-1}>
          <Routes />
        </main>
      </div>
      <TabBar />
      {/* On every screen. It renders nothing unless a teacher is signed in. */}
      <Chatbot />
    </div>
  );
}

/** What opens with no signal. No header links or tabs: none of them would work. */
function OfflineShell(): ReactNode {
  const { config, refresh } = useAppState();

  return (
    <div className="app-shell teacher-shell">
      <header className="app-header">
        <span className="app-brand">
          <span className="app-brand-mark" aria-hidden="true">
            L
          </span>
          {config?.appName ?? 'LessonWell'}
        </span>
        <SignOutButton />
      </header>
      <div className="offline-banner" role="status">
        <span aria-hidden="true">⦸</span>
        No connection to LessonWell. Only what is saved on this device is shown.
      </div>
      <div className="app-body">
        <main className="app-main" id="main" tabIndex={-1}>
          <div className="stack">
            <Button variant="secondary" onClick={() => void refresh()}>
              Try to connect
            </Button>
            <DownloadsScreen />
          </div>
        </main>
      </div>
      <Chatbot />
    </div>
  );
}

function SignOutButton(): ReactNode {
  const { signOut } = useAppState();
  return (
    <Button variant="secondary" onClick={() => void signOut()}>
      Sign out
    </Button>
  );
}

/** "Good morning"/etc. Night gets "Hello" rather than "Good night", which in a
 *  dashboard greeting reads as a farewell, not a welcome. */
const GREETING_TEXT: Record<ReturnType<typeof partOfDay>, string> = {
  morning: 'Good morning',
  afternoon: 'Good afternoon',
  evening: 'Good evening',
  night: 'Hello',
};

/**
 * Current weather at one place, or null until it arrives or if there is no
 * place. Keyed by the coordinates it was fetched for, so a stale result from
 * a previous location (the workspace changing, or the teacher editing her own
 * home location) is never shown for a new one -- compared at render time
 * rather than reset with a synchronous `setState` in the effect, which only
 * the async path needs.
 */
function useWeatherAt(latitude: number | null, longitude: number | null): CurrentWeather | null {
  const [weather, setWeather] = useState<{ lat: number; lon: number; data: CurrentWeather } | null>(
    null,
  );
  useEffect(() => {
    if (latitude === null || longitude === null) return;
    let cancelled = false;
    void currentWeather(latitude, longitude).then((result) => {
      if (!cancelled && result) setWeather({ lat: latitude, lon: longitude, data: result });
    });
    return () => {
      cancelled = true;
    };
  }, [latitude, longitude]);
  return weather && weather.lat === latitude && weather.lon === longitude ? weather.data : null;
}

function AppHeader(): ReactNode {
  const { config, me } = useAppState();
  const route = useRoute();
  const appName = config?.appName ?? 'LessonWell';
  const timezone = me?.workspace?.timezone ?? 'UTC';
  const firstName = (me?.user.displayName ?? '').trim().split(/\s+/)[0] || null;
  const greeting = GREETING_TEXT[partOfDay(zonedParts(new Date(), timezone).minutes)];

  const home = useWeatherAt(me?.user.homeLatitude ?? null, me?.user.homeLongitude ?? null);
  const school = useWeatherAt(me?.workspace?.latitude ?? null, me?.workspace?.longitude ?? null);

  return (
    <header className="app-header">
      <Link to="/" className="app-brand" aria-label={`${appName} home`}>
        <span className="app-brand-mark" aria-hidden="true">
          L
        </span>
        <span className="app-brand-text">
          <span>{appName}</span>
          <span className="app-greeting">
            {firstName ? `${greeting}, ${firstName}` : greeting}
            {home ? (
              <span className="app-weather">
                {' '}
                · <span aria-hidden="true">🏠{home.icon}</span> {home.temperatureC}&deg;C
              </span>
            ) : null}
            {school ? (
              <span className="app-weather">
                {' '}
                · <span aria-hidden="true">🏫{school.icon}</span> {school.temperatureC}&deg;C
              </span>
            ) : null}
          </span>
        </span>
      </Link>
      <div className="row">
        <Link
          to="/settings"
          className="btn btn-ghost teacher-settings-link"
          aria-current={isActive('/settings', route.path) ? 'page' : undefined}
        >
          Settings
        </Link>
      </div>
    </header>
  );
}

function Sidebar(): ReactNode {
  const route = useRoute();

  return (
    <nav className="app-sidebar" aria-label="Main">
      {PRIMARY_NAV.map((item) => (
        <Link
          key={item.to}
          to={item.to}
          className="sidebar-item"
          aria-current={isActive(item.to, route.path) ? 'page' : undefined}
        >
          <span aria-hidden="true">{item.icon}</span>
          {item.label}
        </Link>
      ))}

      <p className="sidebar-group-label">Your work</p>
      <Link
        to="/syllabus"
        className="sidebar-item"
        aria-current={isActive('/syllabus', route.path) ? 'page' : undefined}
      >
        <span aria-hidden="true">☰</span> Syllabus
      </Link>
      <Link
        to="/after-class"
        className="sidebar-item"
        aria-current={isActive('/after-class', route.path) ? 'page' : undefined}
      >
        <span aria-hidden="true">✓</span> After class
      </Link>
      <Link
        to="/lessons"
        className="sidebar-item"
        aria-current={isActive('/lessons', route.path) ? 'page' : undefined}
      >
        <span aria-hidden="true">▧</span> My lessons
      </Link>
      <Link
        to="/quizzes"
        className="sidebar-item"
        aria-current={isActive('/quizzes', route.path) ? 'page' : undefined}
      >
        <span aria-hidden="true">◈</span> Quizzes
      </Link>
      <Link
        to="/history"
        className="sidebar-item"
        aria-current={isActive('/history', route.path) ? 'page' : undefined}
      >
        <span aria-hidden="true">◷</span> Class history
      </Link>
      <Link
        to="/curriculum"
        className="sidebar-item"
        aria-current={isActive('/curriculum', route.path) ? 'page' : undefined}
      >
        <span aria-hidden="true">◫</span> Classes &amp; subjects
      </Link>
      <Link
        to="/tasks"
        className="sidebar-item"
        aria-current={isActive('/tasks', route.path) ? 'page' : undefined}
      >
        <span aria-hidden="true">☑</span> Tasks
      </Link>
      <Link
        to="/downloads"
        className="sidebar-item"
        aria-current={isActive('/downloads', route.path) ? 'page' : undefined}
      >
        <span aria-hidden="true">⬇</span> Downloads
      </Link>
      {/*
       * Last in the group, because it is the one a teacher only wants when
       * something has already gone wrong. It is still in the sidebar: without
       * it the only way in at 900px and up would be to type the address.
       */}
      <Link
        to="/trash"
        className="sidebar-item"
        aria-current={isActive('/trash', route.path) ? 'page' : undefined}
      >
        <span aria-hidden="true">⊘</span> Trash
      </Link>
      <Link
        to="/help"
        className="sidebar-item"
        aria-current={isActive('/help', route.path) ? 'page' : undefined}
      >
        <span aria-hidden="true">?</span> Help
      </Link>

      {/*
       * The "School" group that used to sit here has moved to /office.
       *
       * It was four links at the bottom of a sidebar that only renders at 900px
       * and up, which made the administration area unreachable on a phone for
       * the person whose entire job it is. It is now its own interface with its
       * own navigation.
       */}
    </nav>
  );
}

function TabBar(): ReactNode {
  const route = useRoute();
  return (
    <nav className="tabbar" aria-label="Main">
      {TAB_NAV.map((item) => (
        <Link
          key={item.to}
          to={item.to}
          className="tabbar-item"
          aria-current={isActive(item.to, route.path) ? 'page' : undefined}
        >
          <span className="tabbar-icon" aria-hidden="true">
            {item.icon}
          </span>
          {item.label}
        </Link>
      ))}
    </nav>
  );
}

function isActive(target: string, path: string): boolean {
  if (target === '/') return path === '/';
  return path === target || path.startsWith(`${target}/`);
}

function Routes(): ReactNode {
  const route = useRoute();

  if (route.path === '/') return <TodayScreen />;
  if (route.path === '/planner') return <PlannerScreen />;
  if (route.path === '/assistant') return <AssistantScreen />;
  if (route.path === '/resources') return <ResourcesScreen />;
  if (route.path === '/review') return <ReviewScreen />;
  if (route.path === '/after-class') return <AfterClassScreen />;
  if (route.path === '/tasks') return <TasksScreen />;
  if (route.path === '/downloads') return <DownloadsScreen />;
  if (route.path === '/settings') return <SettingsScreen />;
  if (route.path === '/syllabus') return <SyllabusScreen />;
  if (route.path === '/curriculum') return <CurriculumScreen />;
  if (route.path === '/lessons') return <LessonsScreen />;
  if (route.path === '/quizzes') return <QuizzesScreen />;
  if (route.path === '/history') return <ClassHistoryScreen />;
  if (route.path === '/more') return <MoreScreen />;
  /*
   * The teacher door, not the office.
   *
   * A trash holds one teacher's own deleted work, and migration 0030 narrowed
   * even the Owner's widened read to exclude it -- so there is nobody the
   * office could show this to. Reached from More and from the sidebar rather
   * than from the tab bar: five slots is the most a phone fits, and this is a
   * screen a teacher opens when something has gone wrong, not every day.
   */
  if (route.path === '/trash') return <TrashScreen />;
  if (route.path === '/help') return <HelpScreen />;

  const lesson = matchPath('/lessons/:id', route.path);
  if (lesson) return <LessonEditorScreen lessonId={lesson.id!} />;

  const quiz = matchPath('/quizzes/:id', route.path);
  if (quiz) return <QuizEditorScreen quizId={quiz.id!} />;

  return (
    <div className="stack">
      <h1>Page not found</h1>
      <p className="text-muted">That address does not match anything in LessonWell.</p>
      <Link to="/" className="btn btn-primary" style={{ alignSelf: 'flex-start' }}>
        Go to Today
      </Link>
    </div>
  );
}
