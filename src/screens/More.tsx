/**
 * Everything the phone tab bar has no room for.
 *
 * This screen exists because the sidebar only renders at 900px and up, so on a
 * phone — which is where most teachers actually open this — After class, Tasks,
 * Downloads, Syllabus and Administration had no route at all. The worst of
 * those was After class: a teacher who teaches from the blackboard rather than
 * the projector could not reach it, and every suggestion on the Review screen
 * is built from what that screen records.
 *
 * It is a plain list of destinations with a line of explanation each, rather
 * than a grid of icons. A teacher opening "More" does not already know what is
 * behind each name, and an icon does not tell them.
 */

import type { ReactNode } from 'react';
import { Card } from '../components/ui.js';
import { Link } from '../lib/router.js';
import { useAppState } from '../lib/app-state.js';
import { ROLE_LABELS } from '../../shared/constants.js';
import { OFFICE_PREFIX } from '../lib/door.js';

interface Destination {
  readonly to: string;
  readonly icon: string;
  readonly label: string;
  readonly description: string;
}

const WORK: readonly Destination[] = [
  {
    to: '/after-class',
    icon: '✓',
    label: 'After class',
    description: 'Record what you covered, how the class did, and what to teach again.',
  },
  {
    to: '/syllabus',
    icon: '☰',
    label: 'Syllabus',
    description: 'The topics for each class, and how far through them you are.',
  },
  {
    to: '/history',
    icon: '◷',
    label: 'Class history',
    description: 'Read back what you logged after each class, and the results you recorded with it.',
  },
  {
    to: '/lessons',
    icon: '▧',
    label: 'My lessons',
    description:
      'Every lesson you have written, including ones not attached to a period. Search, copy to another class, or delete.',
  },
  {
    to: '/quizzes',
    icon: '◈',
    label: 'Quizzes',
    description: 'Check the questions and answers, approve a quiz, and tidy up old ones.',
  },
  {
    to: '/curriculum',
    icon: '◫',
    label: 'Classes & subjects',
    description: 'The classes you take, and any subject of your own.',
  },
  {
    to: '/review',
    icon: '◪',
    label: 'Review',
    description: 'Coverage, results and what is worth revisiting.',
  },
  {
    to: '/resources',
    icon: '▤',
    label: 'Resources',
    description: 'Saved links and material shared with your colleagues.',
  },
  {
    to: '/tasks',
    icon: '☑',
    label: 'Tasks',
    description: 'Marking, forms and anything else you have to remember.',
  },
  {
    to: '/downloads',
    icon: '⬇',
    label: 'Downloads',
    description: 'Lessons saved on this device, for a classroom with no signal.',
  },
  /*
   * Last in the list, and the one destination here that a teacher reaches in a
   * hurry. On a phone this is the only way in, because the tab bar has five
   * slots and none of them can be a screen you hope never to need -- so the
   * description says the thing they need to know before they open it: there is
   * still time.
   */
  {
    to: '/trash',
    icon: '⊘',
    label: 'Trash',
    description:
      'Lessons, quizzes, topics and library entries you deleted. You have 30 days to put one back.',
  },
];

export function MoreScreen(): ReactNode {
  const { me, signOut } = useAppState();

  return (
    <div className="stack">
      <h1>More</h1>

      <Card title="Your work">
        <nav className="stack-sm" aria-label="More destinations">
          {WORK.map((item) => (
            <Link key={item.to} to={item.to} className="more-row">
              <span className="more-icon" aria-hidden="true">
                {item.icon}
              </span>
              <span>
                <span className="more-label">{item.label}</span>
                <span className="more-description">{item.description}</span>
              </span>
            </Link>
          ))}
        </nav>
      </Card>

      {/*
       * One door, not four links.
       *
       * This card used to list Administration, Cover, Term report and School
       * timetable -- the only way to reach any of them on a phone, because the
       * sidebar that held them renders at 900px and up. They now have their own
       * interface at /office with its own phone navigation, so what belongs here
       * is the way in, and only for the Owner: an Administrator never sees this
       * screen (App.tsx sends them to the office) and a teacher has nothing on
       * the other side.
       */}
      {me?.membership.role === 'super_admin' ? (
        <Card title="School">
          <nav className="stack-sm" aria-label="School office">
            <Link to={OFFICE_PREFIX} className="more-row">
              <span className="more-icon" aria-hidden="true">
                ⚙
              </span>
              <span>
                <span className="more-label">School office</span>
                <span className="more-description">
                  Staff and invitations, the school timetable, cover for absence, and term
                  reports.
                </span>
              </span>
            </Link>
          </nav>
        </Card>
      ) : null}

      <Card title="Account">
        <p className="text-sm text-muted">
          Signed in as {me?.user.displayName || me?.user.email}
          {me?.membership.role ? ` · ${ROLE_LABELS[me.membership.role]}` : ''}
        </p>
        <Link to="/settings" className="more-row">
          <span className="more-icon" aria-hidden="true">
            ⚙
          </span>
          <span>
            <span className="more-label">Your settings</span>
            <span className="more-description">Language, name and notifications.</span>
          </span>
        </Link>
        <button type="button" className="btn btn-ghost" onClick={() => void signOut()}>
          Sign out
        </button>
      </Card>
    </div>
  );
}
