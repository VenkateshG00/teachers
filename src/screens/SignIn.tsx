/**
 * Sign-in, for either door.
 *
 * Public registration does not exist: an account is created by invitation only
 * (brief §3). The screen offers a password sign-in and a magic link, and says the
 * same thing either way about whether an address has an account, so it cannot be
 * used to enumerate staff (security check 24).
 *
 * WHY ONE COMPONENT FOR TWO DOORS. The teacher app and the school office have
 * separate sign-in pages, and they must not become two implementations of
 * authentication. Everything that could be got wrong -- the non-enumerable
 * wording, the magic-link branch, the error handling -- is shared; only the
 * words and the colour differ. A second copy of this file would be the place a
 * security property quietly stopped holding on one door and not the other.
 *
 * WHAT MUST NOT DIFFER. Neither door may say anything, before a successful
 * sign-in, about whether an address exists or what role it holds. The office
 * door saying "no administrator by that address" would hand an outsider a way to
 * enumerate the school's staff BY ROLE, which is worse than the enumeration the
 * single door was already careful to avoid. The wrong-door message therefore
 * lives in App.tsx and appears only after the password has been accepted.
 */

import { useState } from 'react';
import type { ReactNode } from 'react';
import { signInWithPassword, signInWithMagicLink } from '../lib/auth.js';
import { useAppState } from '../lib/app-state.js';
import { Button, Callout, Form, TextField } from '../components/ui.js';
import type { Door } from '../lib/door.js';

/**
 * What each door says about itself.
 *
 * A teacher opening the office door by mistake should be able to tell from the
 * heading alone, before typing anything -- that is the whole point of a separate
 * page. Neither wording reveals who holds an account.
 */
const DOOR_COPY = {
  teacher: {
    label: 'Teacher workspace',
    heading: 'Your teaching day, in one place.',
    description: 'Plan your classes, prepare lessons and open them when it’s time to teach.',
    formHelp: 'Use the email address on your school invitation.',
    features: [
      { icon: '▦', label: 'See your next class' },
      { icon: '✎', label: 'Plan and save lessons' },
      { icon: '▶', label: 'Teach with Class Mode' },
    ],
  },
  office: {
    label: 'School office',
    heading: 'Keep the school day running.',
    description: 'Manage staff, the school timetable and cover for absences.',
    formHelp: 'Use the email address on your school office invitation.',
    features: [
      { icon: '▤', label: 'Staff and invitations' },
      { icon: '▦', label: 'School timetable' },
      { icon: '⇄', label: 'Arrange class cover' },
    ],
  },
} as const satisfies Record<Door, unknown>;

export function SignInScreen({ door = 'teacher' }: { door?: Door }): ReactNode {
  const { config, refresh } = useAppState();
  const [mode, setMode] = useState<'password' | 'link'>('password');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sent, setSent] = useState(false);
  const copy = DOOR_COPY[door];

  const submit = async (): Promise<void> => {
    setError(null);
    setBusy(true);
    try {
      if (mode === 'password') {
        await signInWithPassword(email.trim(), password);
        await refresh();
      } else {
        await signInWithMagicLink(email.trim());
        setSent(true);
      }
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Sign-in failed.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <main className={`auth-screen sign-in sign-in-${door}`}>
      <div className="sign-in-layout">
        <section className="sign-in-intro" aria-labelledby="sign-in-heading">
          <div className="sign-in-brand app-brand">
            <span className="app-brand-mark" aria-hidden="true">
              L
            </span>
            <span>{config?.appName ?? 'LessonWell'}</span>
          </div>
          <div className="sign-in-message">
            <p className="sign-in-door">{copy.label}</p>
            <h1 id="sign-in-heading">{copy.heading}</h1>
            <p className="sign-in-description">{copy.description}</p>
          </div>
          <ul className="sign-in-features">
            {copy.features.map(({ icon, label }) => (
              <li key={label}>
                <span aria-hidden="true">{icon}</span>
                {label}
              </li>
            ))}
          </ul>
        </section>

        <section className="sign-in-panel" aria-labelledby="sign-in-form-heading">
          <div className="stack-sm">
            <h2 id="sign-in-form-heading">{sent ? 'Check your email' : 'Sign in'}</h2>
            {!sent ? <p className="text-muted">{copy.formHelp}</p> : null}
          </div>
          {sent ? (
            <Callout tone="success">
              If that address has an account, a sign-in link is on its way. Open it on this
              device, in this same browser — it will not sign you in anywhere else.
            </Callout>
          ) : (
            <>
              <div className="sign-in-methods" role="group" aria-label="Sign-in method">
                {(['password', 'link'] as const).map((method) => (
                  <Button
                    key={method}
                    variant="ghost"
                    aria-pressed={mode === method}
                    disabled={busy}
                    onClick={() => {
                      setMode(method);
                      setError(null);
                    }}
                  >
                    {/*
                      The link door is a RECOVERY route, not a taste in
                      sign-in methods. Offered as the neutral alternative
                      "Sign-in link", a teacher with no password -- which,
                      until onboarding offered one, was every invited teacher
                      -- had nothing on this screen telling them which button
                      was the way in, and nothing anywhere said the word
                      "forgotten". Naming it changes no security property: the
                      question is about the person, never about the address, and
                      what comes back still says "if that address has an
                      account" (see the file header).
                    */}
                    {method === 'password' ? 'Password' : 'Forgotten your password?'}
                  </Button>
                ))}
              </div>
              <Form onSubmit={() => void submit()}>
                <TextField
                  label="Email address"
                  type="email"
                  value={email}
                  onChange={setEmail}
                  required
                  autoComplete="username"
                  placeholder="you@school.example"
                />

                {mode === 'password' ? (
                  <TextField
                    label="Password"
                    type="password"
                    value={password}
                    onChange={setPassword}
                    required
                    autoComplete="current-password"
                  />
                ) : null}

                {error ? <Callout tone="danger">{error}</Callout> : null}

                <div className="sign-in-submit">
                  <Button type="submit" variant="primary" block loading={busy}>
                    {mode === 'password' ? 'Sign in' : 'Email me a sign-in link'}
                  </Button>
                </div>
              </Form>
            </>
          )}
          <footer className="sign-in-footer">
            <p>Access is by invitation. Ask your school administrator if you need an account.</p>
            {door === 'office' ? (
              <p>
                <a href="/">Go to the teacher workspace</a>
              </p>
            ) : null}
          </footer>
        </section>
      </div>
    </main>
  );
}
