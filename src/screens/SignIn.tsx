/**
 * Shared, invite-only sign-in. The authenticated membership determines the
 * destination, so the form can give everyone the same text and recovery options.
 */
import { useState } from 'react';
import type { ReactNode } from 'react';
import { signInWithPassword, signInWithMagicLink } from '../lib/auth.js';
import { useAppState } from '../lib/app-state.js';
import { Button, Callout, Form, TextField } from '../components/ui.js';

export function SignInScreen(): ReactNode {
  const { config, refresh } = useAppState();
  const [mode, setMode] = useState<'password' | 'link'>('password');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sent, setSent] = useState(false);

  const submit = async (): Promise<void> => {
    if (busy) return;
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
    <main className="auth-screen sign-in">
      <div className="sign-in-layout">
        <div className="sign-in-intro">
          <div className="sign-in-brand app-brand">
            <span className="app-brand-mark" aria-hidden="true">L</span>
            <span>{config?.appName ?? 'LessonWell'}</span>
          </div>
          <p className="sign-in-description">
            Sign in once to open Teaching or School Office based on your account.
          </p>
        </div>

        <section className="sign-in-panel" aria-labelledby="sign-in-form-heading">
          <div className="stack-sm">
            <h1 id="sign-in-form-heading">
              {sent ? 'Check your email' : mode === 'link' ? 'Get a sign-in link' : 'Sign in'}
            </h1>
            {!sent ? (
              <p className="text-muted">Use the email address on your school invitation.</p>
            ) : null}
          </div>

          {sent ? (
            <div role="status">
              <Callout tone="success">
                If that address has an account, a sign-in link is on its way. Open it in the same
                browser where you requested it.
              </Callout>
            </div>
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

              <Button type="submit" variant="primary" block loading={busy}>
                {mode === 'password' ? 'Sign in' : 'Email me a sign-in link'}
              </Button>
            </Form>
          )}

          <Button
            className="sign-in-recovery"
            variant="ghost"
            disabled={busy}
            onClick={() => {
              setMode(mode === 'password' ? 'link' : 'password');
              setSent(false);
              setError(null);
            }}
          >
            {mode === 'password' ? 'Forgotten your password?' : 'Back to sign in'}
          </Button>

          <p className="sign-in-footer">
            Access is by invitation. Ask your school administrator if you need an account.
          </p>
        </section>
      </div>
    </main>
  );
}
