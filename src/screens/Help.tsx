/**
 * A plain-language guide to the teacher side of the app, written for a
 * teacher opening it for the first time, not for a developer.
 *
 * Short sentences, everyday words, one small action at a time ("Tap...",
 * "Type...", "Open..."). No feature is explained twice — each topic owns the
 * one thing it does, and points at another topic by name rather than
 * repeating it, so this stays a guide a teacher can actually read, not a
 * second copy of every screen's own text.
 *
 * `<details>`/`<summary>` rather than a custom accordion: it needs no
 * JavaScript to open or close, works with a screen reader by default, and a
 * phone's own "find on page" can still search text that is closed.
 */

import type { ReactNode } from 'react';
import { Card } from '../components/ui.js';

interface Topic {
  readonly question: string;
  readonly body: ReactNode;
}

const TOPICS: readonly Topic[] = [
  {
    question: 'What does "Today" show me?',
    body: (
      <>
        <p>Today is the first screen you see. It shows:</p>
        <ul>
          <li>Your next class, and the lesson for it (if you made one).</li>
          <li>Any task due today.</li>
          <li>A quote for the day.</li>
        </ul>
        <p>
          If a class on Today says <strong>no lesson yet</strong>, tap it to go and make one.
        </p>
      </>
    ),
  },
  {
    question: 'How do I see my whole week?',
    body: (
      <>
        <p>Open <strong>Planner</strong>. It shows every class you teach, day by day.</p>
        <p>Tap any period to open or start a lesson for it.</p>
        <p>
          If your timetable is wrong, ask your school office to fix it — teachers cannot change
          the timetable themselves.
        </p>
      </>
    ),
  },
  {
    question: 'How do I write a lesson?',
    body: (
      <>
        <p>Tap a period in Planner, or Today, to open the lesson editor.</p>
        <p>You can type the lesson yourself, or let the <strong>Assistant</strong> write a first draft for you.</p>
        <p>
          A lesson the Assistant writes is always a <strong>draft</strong>. Read it, fix anything
          wrong, then tap <strong>Approve</strong>. Only an approved lesson can be taught from or
          shown to the class.
        </p>
      </>
    ),
  },
  {
    question: 'What is the Assistant, and is it always right?',
    body: (
      <>
        <p>
          The Assistant is a helper that can write a lesson, a quiz, or answer a quick question,
          using AI.
        </p>
        <p>
          It is a help, not a teacher. It can get facts wrong, or miss something about your own
          class. Always read what it writes before you use it.
        </p>
        <p>Each school has a daily limit on how much the Assistant can be used. If you hit the limit, try again tomorrow.</p>
      </>
    ),
  },
  {
    question: 'How do I make a quiz?',
    body: (
      <>
        <p>Open a lesson, then open its quiz, or go to <strong>Quizzes</strong> from More.</p>
        <p>
          You can write the questions yourself, or ask the Assistant to make some from the
          lesson.
        </p>
        <p>
          A quiz also needs to be <strong>approved</strong> before it can be shown to the class or
          used in Class Mode.
        </p>
      </>
    ),
  },
  {
    question: 'How do I teach from a lesson in class (Class Mode)?',
    body: (
      <>
        <p>Open an approved lesson and tap <strong>Teach</strong> (or open it from Today).</p>
        <p>This shows the lesson full-screen — good for a projector or a shared phone.</p>
        <p>
          If there is a quiz for that lesson, you can show its questions on the same screen, and
          reveal the answer only when you are ready.
        </p>
        <p>
          Class Mode works even with no internet, as long as you <strong>saved the lesson for
          offline</strong> before class. See &ldquo;What if there is no internet?&rdquo; below.
        </p>
      </>
    ),
  },
  {
    question: 'What do I do after the class is over?',
    body: (
      <>
        <p>Open <strong>After class</strong> (from More, or the tab bar on a phone).</p>
        <p>
          Write a short note: what you covered, how it went, and anything to teach again. This
          takes less than a minute, and it is what <strong>Review</strong> and{' '}
          <strong>Class history</strong> are built from.
        </p>
        <p>You can also record the class&rsquo;s quiz result here — how many were present, and the average score.</p>
      </>
    ),
  },
  {
    question: 'What is Review, and what is Class history?',
    body: (
      <>
        <p>
          <strong>Review</strong> shows what you have taught recently, and gently suggests what
          to revisit, based on your own After-class notes.
        </p>
        <p>
          <strong>Class history</strong> is every note and result you have ever recorded, so you
          can look back at any date.
        </p>
      </>
    ),
  },
  {
    question: 'What is the Syllabus screen for?',
    body: (
      <>
        <p>It lists the topics for each class and subject, and whether each one is taught yet.</p>
        <p>Tick a topic off once you have taught it, so Today and Review both know where you are.</p>
      </>
    ),
  },
  {
    question: 'What are Tasks?',
    body: (
      <>
        <p>
          A simple list of things to remember — marking to finish, a form to submit, anything at
          all.
        </p>
        <p>
          You can also set a date and time on a task and get a reminder on your phone, if you
          turned reminders on in Settings.
        </p>
      </>
    ),
  },
  {
    question: 'What are Resources?',
    body: (
      <>
        <p>A place for links and files worth keeping — your own, or ones a colleague shared with you.</p>
        <p>
          If you publish a lesson or quiz to the school library, other teachers can find and use
          it from here too.
        </p>
      </>
    ),
  },
  {
    question: 'What if there is no internet?',
    body: (
      <>
        <p>
          Open <strong>Downloads</strong> and save the lessons you will need before you lose
          signal — a staffroom with wifi, the night before, anywhere with a connection.
        </p>
        <p>
          A saved lesson, and its quiz, still open in Class Mode with no internet at all. Nothing
          else in the app needs a connection to show you what is already saved.
        </p>
        <p>The app tells you when it cannot reach the internet, so you always know.</p>
      </>
    ),
  },
  {
    question: 'I deleted something by mistake. Can I get it back?',
    body: (
      <>
        <p>
          Open <strong>Trash</strong>. A deleted lesson, quiz, topic, or library entry stays there
          for 7 days before it is gone for good.
        </p>
        <p>Open it and tap <strong>Restore</strong> to bring it back.</p>
      </>
    ),
  },
  {
    question: 'How do I change my name, language, or password?',
    body: (
      <>
        <p>Open <strong>Settings</strong>.</p>
        <p>
          There you can change your name, your preferred language, set or change your password,
          and turn on a morning reminder.
        </p>
        <p>
          Settings is also where you can set your own <strong>home location</strong>, so your
          greeting shows today&rsquo;s weather there too.
        </p>
      </>
    ),
  },
  {
    question: 'Why does the header say "Good morning" or show the weather?',
    body: (
      <>
        <p>The greeting changes through the day, and is nothing to worry about.</p>
        <p>
          The weather beside it is for your school (if the office has set a location) and for
          your own home (if you set one in Settings). Nothing here uses your phone&rsquo;s GPS —
          both are places chosen by name, not by where your phone is right now.
        </p>
      </>
    ),
  },
  {
    question: 'How do I sign out?',
    body: (
      <>
        <p>Open <strong>More</strong>, then tap <strong>Sign out</strong> at the bottom.</p>
        <p>
          Do this before handing the phone to someone else. Signing out removes any lessons saved
          on that device for your account.
        </p>
      </>
    ),
  },
  {
    question: 'Something looks wrong, or I am stuck. What do I do?',
    body: (
      <>
        <p>Try closing the app and opening it again first — that fixes most odd screens.</p>
        <p>
          If a lesson, quiz, or your account still will not open, tell your school office. They
          can look into it for you.
        </p>
      </>
    ),
  },
];

export function HelpScreen(): ReactNode {
  return (
    <div className="stack">
      <h1>Help</h1>
      <p className="text-muted">
        A simple guide to this app, in plain words. Tap a question to open it.
      </p>
      <Card>
        <div className="stack-sm">
          {TOPICS.map((topic) => (
            <details key={topic.question} className="help-topic">
              <summary className="help-question">{topic.question}</summary>
              <div className="help-answer">{topic.body}</div>
            </details>
          ))}
        </div>
      </Card>
    </div>
  );
}
