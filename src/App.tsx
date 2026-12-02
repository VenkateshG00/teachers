/**
 * The application shell and route table.
 *
 * Navigation priority follows the brief: Today, Planner, Assistant, Resources and
 * Review are the five primary destinations; everything administrative is behind
 * a separate Admin area that only a Super Admin can see.
 */

import type { ReactNode } from 'react';
import { useAppState } from './lib/app-state.js';
import { matchPath, useRoute, Link, useNavigate } from './lib/router.js';
import { Loading, Callout, Button } from './components/ui.js';
import { SignInScreen } from './screens/SignIn.js';
import { OnboardingScreen } from './screens/Onboarding.js';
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
import { AdminScreen } from './screens/Admin.js';
import { SettingsScreen } from './screens/Settings.js';
import { canAdminister } from '../shared/constants.js';
import { WorksheetPrintScreen } from './screens/WorksheetPrint.js';
import { LessonPrintScreen } from './screens/LessonPrint.js';
import { SyllabusScreen } from './screens/Syllabus.js';
import { CurriculumScreen } from './screens/Curriculum.js';
import { LessonsScreen } from './screens/Lessons.js';
import { QuizzesScreen } from './screens/Quizzes.js';
import { QuizEditorScreen } from './screens/QuizEditor.js';
import { AdminTimetableScreen } from './screens/AdminTimetable.js';
import { ClassHistoryScreen } from './screens/ClassHistory.js';
import { TermReportScreen } from './screens/TermReport.js';
import { SubstituteScreen } from './screens/Substitute.js';
import { MoreScreen } from './screens/More.js';
import { Chatbot } from './components/Chatbot.js';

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
  const { phase, errorMessage, refresh, online } = useAppState();
  const route = useRoute();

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

  if (phase === 'signed_out') return <SignInScreen />;

  if (phase === 'suspended') {
    return (
      <div className="auth-screen">
        <div className="auth-card stack">
          <h1>Your account is suspended</h1>
          <Callout tone="warning">
            Your access to this school workspace has been paused. Please contact your school
            administrator. Lessons you already downloaded to this device stay readable offline
            until you sign out.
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

  if (phase === 'needs_onboarding') return <OnboardingScreen />;

  // Class Mode and the print views are full-screen: no shell, no navigation.
  const classMode = matchPath('/class/:lessonId', route.path);
  if (classMode) return <ClassModeScreen lessonId={classMode.lessonId!} />;

  const lessonPrint = matchPath('/print/lesson/:lessonId', route.path);
  if (lessonPrint) return <LessonPrintScreen lessonId={lessonPrint.lessonId!} />;

  const worksheet = matchPath('/print/worksheet/:lessonId', route.path);
  if (worksheet) return <WorksheetPrintScreen lessonId={worksheet.lessonId!} />;

  return (
    <div className="app-shell">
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
        <main className="app-main" id="main">
          <Routes />
        </main>
      </div>
      <TabBar />
      {/* On every screen. It renders nothing unless a teacher is signed in. */}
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

function AppHeader(): ReactNode {
  const { me, config } = useAppState();
  const navigate = useNavigate();
  const appName = config?.appName ?? 'LessonWell';

  return (
    <header className="app-header">
      <Link to="/" className="app-brand" aria-label={`${appName} home`}>
        <span className="app-brand-mark" aria-hidden="true">
          L
        </span>
        <span>{appName}</span>
      </Link>
      <div className="row">
        {canAdminister(me?.membership.role) ? (
          <Button size="sm" variant="ghost" onClick={() => navigate('/admin')}>
            Admin
          </Button>
        ) : null}
        <Button size="sm" variant="ghost" onClick={() => navigate('/settings')}>
          Settings
        </Button>
      </div>
    </header>
  );
}

function Sidebar(): ReactNode {
  const route = useRoute();
  const { me } = useAppState();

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

      {canAdminister(me?.membership.role) ? (
        <>
          <p className="sidebar-group-label">School</p>
          <Link
            to="/admin"
            className="sidebar-item"
            /* An exact match, not `isActive`: that one is a prefix test, so
               /admin/timetable would light up Administration as well. */
            aria-current={route.path === '/admin' ? 'page' : undefined}
          >
            <span aria-hidden="true">⚙</span> Administration
          </Link>
          <Link
            to="/admin/timetable"
            className="sidebar-item"
            aria-current={isActive('/admin/timetable', route.path) ? 'page' : undefined}
          >
            <span aria-hidden="true">▦</span> School timetable
          </Link>
          <Link
            to="/admin/substitute"
            className="sidebar-item"
            aria-current={isActive('/admin/substitute', route.path) ? 'page' : undefined}
          >
            <span aria-hidden="true">⇄</span> Cover for absence
          </Link>
          <Link
            to="/admin/term-report"
            className="sidebar-item"
            aria-current={isActive('/admin/term-report', route.path) ? 'page' : undefined}
          >
            <span aria-hidden="true">▥</span> Term report
          </Link>
        </>
      ) : null}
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
  const { me } = useAppState();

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

  const lesson = matchPath('/lessons/:id', route.path);
  if (lesson) return <LessonEditorScreen lessonId={lesson.id!} />;

  const quiz = matchPath('/quizzes/:id', route.path);
  if (quiz) return <QuizEditorScreen quizId={quiz.id!} />;

  if (route.path.startsWith('/admin')) {
    // Server-side authorization is what actually protects the admin API; this
    // only avoids showing a teacher a screen that would fail every request.
    if (!canAdminister(me?.membership.role)) {
      return <Callout tone="warning">You do not have access to the administration area.</Callout>;
    }
    if (route.path === '/admin/timetable') return <AdminTimetableScreen />;
    if (route.path === '/admin/term-report') return <TermReportScreen />;
    if (route.path === '/admin/substitute') return <SubstituteScreen />;
    return <AdminScreen />;
  }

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
