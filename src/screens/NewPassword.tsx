/**
 * Choosing a new password after opening a reset link.
 *
 * WHY THIS SCREEN EXISTS. Supabase detects a recovery link's token in the URL
 * and establishes a session from it automatically -- which, before this
 * screen, meant the teacher who clicked the link in their email landed
 * quietly on Today with their new session and no new password: the thing the
 * whole email was for never happened, and nothing on screen said why. The
 * `PASSWORD_RECOVERY` event is the one place the app can tell "a session now
 * exists" apart from "a session now exists because of a reset link"
 * (`src/lib/app-state.tsx`), and this is where that event leads.
 *
 * `setPassword` is the same call Settings uses for an ordinary change: there
 * is no separate "recovery" API, because the recovery session Supabase just
 * created IS the authorisation. Saving here finishes the sign-in the same way
 * an ordinary one does, by calling `refresh()` -- there is no separate
 * "continue" step, because the whole point was to get in.
 */

import { useState } from 'react';
import type { ReactNode } from 'react';
import { setPassword } from '../lib/auth.js';
import { useAppState } from '../lib/app-state.js';
import { Button, Callout, Form, TextField } from '../components/ui.js';

export function NewPasswordScreen(): ReactNode {
  const { config, refresh, signOut } = useAppState();
  const [password, setPasswordValue] = useState('');
  const [confirm, setConfirm] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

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
          <p className="text-muted">Choose a new password to finish signing in.</p>
        </div>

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
      </div>
    </div>
  );
}
