/**
 * Sign-in.
 *
 * Public registration does not exist: an account is created by invitation only
 * (brief §3). The screen offers a password sign-in and a magic link, and says the
 * same thing either way about whether an address has an account, so it cannot be
 * used to enumerate staff (security check 24).
 */

import { useState } from 'react';
import type { ReactNode } from 'react';
import { signInWithPassword, signInWithMagicLink } from '../lib/auth.js';
import { useAppState } from '../lib/app-state.js';
import { Button, Callout, Card, Form, TextField } from '../components/ui.js';

export function SignInScreen(): ReactNode {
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
          <p className="text-muted">Sign in to plan your classes.</p>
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

        <p className="text-sm text-muted">
          LessonWell is invite-only. If you do not have an account yet, ask your school
          administrator to invite you.
        </p>
      </div>
    </div>
  );
}
