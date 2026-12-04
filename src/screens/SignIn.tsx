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
import { Button, Callout, Card, Form, TextField } from '../components/ui.js';
import type { Door } from '../lib/door.js';

/**
 * What each door says about itself.
 *
 * A teacher opening the office door by mistake should be able to tell from the
 * heading alone, before typing anything -- that is the whole point of a separate
 * page. Neither wording reveals who holds an account.
 */
const DOOR_COPY: Record<Door, { heading: string; blurb: string; footer: string }> = {
  teacher: {
    heading: 'Sign in to plan your classes.',
    blurb: '',
    footer:
      'LessonWell is invite-only. If you do not have an account yet, ask your school administrator to invite you.',
  },
  office: {
    heading: 'School office',
    blurb: 'Staff, the school timetable, cover for absence and school settings.',
    footer:
      'This is the administration area. If you are a teacher, your classes are on the main LessonWell page.',
  },
};

export function SignInScreen({ door = 'teacher' }: { door?: Door }): ReactNode {
  const { config, refresh } = useAppState();
  const [mode, setMode] = useState<'password' | 'link'>('password');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sent, setSent] = useState(false);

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
    <div className="auth-screen">
      <div className="auth-card stack">
        <div className="stack-sm">
          <h1>{config?.appName ?? 'LessonWell'}</h1>
          {door === 'office' ? (
            <>
              <p className="auth-door-label">{DOOR_COPY.office.heading}</p>
              <p className="text-muted">{DOOR_COPY.office.blurb}</p>
            </>
          ) : (
            <p className="text-muted">{DOOR_COPY.teacher.heading}</p>
          )}
        </div>

        <Card>
          {sent ? (
            <Callout tone="success">
              If that address has an account, a sign-in link is on its way. The link opens
              LessonWell directly — you can close this tab.
            </Callout>
          ) : (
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

              <div className="stack-sm" style={{ marginTop: 'var(--space-4)' }}>
                <Button type="submit" variant="primary" block loading={busy}>
                  {mode === 'password' ? 'Sign in' : 'Email me a sign-in link'}
                </Button>
                <Button
                  variant="ghost"
                  block
                  onClick={() => {
                    setMode(mode === 'password' ? 'link' : 'password');
                    setError(null);
                  }}
                >
                  {mode === 'password' ? 'Use a sign-in link instead' : 'Use a password instead'}
                </Button>
              </div>
            </Form>
          )}
        </Card>

        <p className="text-sm text-muted">{DOOR_COPY[door].footer}</p>
      </div>
    </div>
  );
}
