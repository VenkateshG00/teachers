/**
 * Choosing a password after opening an invitation or a reset link.
 *
 * Without this screen either link signs the person straight in and the thing
 * the email was for never happens. `src/lib/auth-links.ts` remembers that a
 * password is still owed; saving one here clears that, and `refresh()` then
 * carries on to onboarding for a new teacher or into the app for anyone else.
 *
 * An account with an authenticator is asked for its code first: Supabase will
 * not change the password of a session that has not used it.
 *
 * `setPassword` is the same call Settings uses: there is no separate "recovery"
 * API, because the session the link created IS the authorisation.
 */

import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { confirmMfaEnrollment, mfaFactorOwed, setPassword } from '../lib/auth.js';
import { useAppState } from '../lib/app-state.js';
import { Button, Callout, Form, TextField } from '../components/ui.js';

export function NewPasswordScreen(): ReactNode {
  const { config, me, refresh, signOut } = useAppState();
  const [password, setPasswordValue] = useState('');
  const [confirm, setConfirm] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [factorId, setFactorId] = useState<string | null>(null);
  const [code, setCode] = useState('');

  useEffect(() => {
    mfaFactorOwed()
      .then(setFactorId)
      .catch((caught: unknown) => {
        setError(caught instanceof Error ? caught.message : 'Could not check your account.');
      });
  }, []);

  const verify = async (): Promise<void> => {
    setError(null);
    setBusy(true);
    try {
      await confirmMfaEnrollment(factorId!, code.trim());
      setFactorId(null);
    } catch (caught) {
      setCode('');
      setError(caught instanceof Error ? caught.message : 'That code could not be checked.');
    } finally {
      setBusy(false);
    }
  };

  const submit = async (): Promise<void> => {
    setError(null);
    setBusy(true);
    try {
      await setPassword(password);
      await refresh();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Could not save that password.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="auth-screen">
      <div className="auth-card stack">
        <div className="stack-sm">
          <h1>{config?.appName ?? 'LessonWell'}</h1>
          <p className="text-muted">
            {me?.user.onboarded === false
              ? 'Welcome. Choose a password to finish setting up your account'
              : 'Choose a new password to finish signing in'}
            {me?.user.email ? ` for ${me.user.email}` : ''}.
          </p>
        </div>

        {factorId ? (
          <Form onSubmit={() => void verify()}>
            <TextField
              label="The six-digit code"
              value={code}
              onChange={setCode}
              required
              autoComplete="one-time-code"
              maxLength={6}
              hint="From your authenticator app. If you no longer have it, cancel and ask your school administrator."
            />

            {error ? <Callout tone="danger">{error}</Callout> : null}

            <div className="stack-sm" style={{ marginTop: 'var(--space-4)' }}>
              <Button
                type="submit"
                variant="primary"
                block
                loading={busy}
                disabled={code.trim().length !== 6}
              >
                Check code
              </Button>
              <Button variant="ghost" block onClick={() => void signOut()}>
                Cancel and sign out
              </Button>
            </div>
          </Form>
        ) : (
          <Form onSubmit={() => void submit()}>
            <TextField
              label="New password"
              type="password"
              value={password}
              onChange={setPasswordValue}
              required
              autoComplete="new-password"
              hint="At least 8 characters. Use something you will remember on a Monday morning."
            />
            <TextField
              label="Type it again"
              type="password"
              value={confirm}
              onChange={setConfirm}
              required
              autoComplete="new-password"
              error={confirm !== '' && confirm !== password ? 'These do not match.' : undefined}
            />

            {error ? <Callout tone="danger">{error}</Callout> : null}

            <div className="stack-sm" style={{ marginTop: 'var(--space-4)' }}>
              <Button
                type="submit"
                variant="primary"
                block
                loading={busy}
                disabled={password.length < 8 || password !== confirm}
              >
                Save password and continue
              </Button>
              <Button variant="ghost" block onClick={() => void signOut()}>
                Cancel and sign out
              </Button>
            </div>
          </Form>
        )}
      </div>
    </div>
  );
}
