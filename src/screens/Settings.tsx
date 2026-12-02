/** The teacher's own settings: name, language, reminders, and sign-out. */

import { useCallback, useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { api } from '../lib/api.js';
import {
  setPassword,
  listMfaFactors,
  startMfaEnrollment,
  confirmMfaEnrollment,
  removeMfaFactor,
} from '../lib/auth.js';
import type { MfaEnrollment } from '../lib/auth.js';
import { useAppState, useMe } from '../lib/app-state.js';
import { Button, Callout, Card, SelectField, TextField } from '../components/ui.js';
import { ROLE_LABELS, LANGUAGES, LANGUAGE_LABELS } from '../../shared/constants.js';
import type { Language } from '../../shared/constants.js';
import { getPublicConfig } from '../lib/auth.js';

export function SettingsScreen(): ReactNode {
  const { signOut, refresh, config } = useAppState();
  const me = useMe();
  const [displayName, setDisplayName] = useState(me.user.displayName);
  const [language, setLanguage] = useState<Language>(me.user.preferredLanguage);
  const [busy, setBusy] = useState(false);
  const [password, setPasswordValue] = useState('');
  const [confirm, setConfirm] = useState('');
  const [savingPassword, setSavingPassword] = useState(false);
  const [passwordNotice, setPasswordNotice] = useState<string | null>(null);
  const [passwordError, setPasswordError] = useState<string | null>(null);

  /**
   * Sets a password on the teacher's own account.
   *
   * Supabase does this against the CURRENT session, so there is no "old
   * password" field and no way to change somebody else's — the session is the
   * authorisation. Clearing the fields on success matters: a password left
   * sitting in a form on a shared staffroom machine is the thing this feature
   * is meant to avoid.
   */
  const savePassword = async (): Promise<void> => {
    setSavingPassword(true);
    setPasswordError(null);
    setPasswordNotice(null);
    try {
      await setPassword(password);
      setPasswordValue('');
      setConfirm('');
      setPasswordNotice('Password saved. You can now sign in with it.');
    } catch (caught) {
      setPasswordError(caught instanceof Error ? caught.message : 'Could not set that password.');
    } finally {
      setSavingPassword(false);
    }
  };
  /* ------------------------------------------------------------------ MFA */
  const [factors, setFactors] = useState<{ id: string; verified: boolean }[]>([]);
  const [enrolment, setEnrolment] = useState<MfaEnrollment | null>(null);
  const [mfaCode, setMfaCode] = useState('');
  const [mfaBusy, setMfaBusy] = useState(false);
  const [mfaError, setMfaError] = useState<string | null>(null);
  const [mfaNotice, setMfaNotice] = useState<string | null>(null);

  const refreshFactors = useCallback(async (): Promise<void> => {
    try {
      setFactors(await listMfaFactors());
    } catch {
      // Not fatal: the rest of Settings must still work if this one call fails.
      setFactors([]);
    }
  }, []);

  useEffect(() => {
    void refreshFactors();
  }, [refreshFactors]);

  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const [pushState, setPushState] = useState<'unsupported' | 'unconfigured' | 'denied' | 'off' | 'on'>('off');
  const [reminderTime, setReminderTime] = useState('07:00');

  useEffect(() => {
    if (!('Notification' in window) || !('serviceWorker' in navigator)) {
      setPushState('unsupported');
      return;
    }
    if (!config?.capabilities.push) {
      setPushState('unconfigured');
      return;
    }
    if (Notification.permission === 'denied') {
      setPushState('denied');
      return;
    }
    void api
      .get<{ available: boolean; subscriptions: { reminder_time: string }[] }>('/api/push/status')
      .then((status) => {
        if (status.subscriptions.length > 0) {
          setPushState('on');
          setReminderTime(status.subscriptions[0]!.reminder_time.slice(0, 5));
        } else setPushState('off');
      })
      .catch(() => setPushState('off'));
  }, [config]);

  const save = async (): Promise<void> => {
    setBusy(true);
    setNotice(null);
    try {
      await api.patch('/api/me', { displayName: displayName.trim(), preferredLanguage: language });
      await refresh();
      setNotice('Saved.');
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Could not save.');
    } finally {
      setBusy(false);
    }
  };

  const enableReminders = async (): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      const permission = await Notification.requestPermission();
      if (permission !== 'granted') {
        setPushState(permission === 'denied' ? 'denied' : 'off');
        return;
      }

      const registration = await navigator.serviceWorker.ready;
      const publicConfig = getPublicConfig();
      if (!publicConfig?.vapidPublicKey) throw new Error('Reminders are not configured.');

      const subscription = await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(publicConfig.vapidPublicKey),
      });

      const json = subscription.toJSON() as { endpoint?: string; keys?: { p256dh: string; auth: string } };
      await api.post('/api/push/subscribe', {
        endpoint: json.endpoint,
        keys: json.keys,
        reminderTime,
      });
      setPushState('on');
      setNotice('Morning reminders are on.');
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Could not turn on reminders.');
    } finally {
      setBusy(false);
    }
  };

  const disableReminders = async (): Promise<void> => {
    setBusy(true);
    try {
      const registration = await navigator.serviceWorker.ready;
      const subscription = await registration.pushManager.getSubscription();
      const endpoint = subscription?.endpoint;
      await subscription?.unsubscribe();
      // Name this device, so a teacher turning reminders off on their phone
      // does not also turn them off on the staffroom computer.
      await api.delete(
        endpoint
          ? `/api/push/subscribe?endpoint=${encodeURIComponent(endpoint)}`
          : '/api/push/subscribe',
      );
      setPushState('off');
      setNotice('Reminders are off.');
    } catch {
      setError('Could not turn reminders off.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="stack">
      <h1>Settings</h1>

      {notice ? <Callout tone="success">{notice}</Callout> : null}
      {error ? <Callout tone="danger">{error}</Callout> : null}

      <Card title="You">
        <TextField label="Your name" value={displayName} onChange={setDisplayName} />
        <SelectField
          label="Preferred language"
          value={language}
          onChange={(value) => setLanguage(value as Language)}
          options={LANGUAGES.map((l) => ({ value: l, label: LANGUAGE_LABELS[l] }))}
        />
        <p className="text-sm text-muted">
          Signed in as {me.user.email ?? 'this account'} · {ROLE_LABELS[me.membership.role] ?? me.membership.role}
        </p>
        <Button variant="primary" loading={busy} onClick={() => void save()}>
          Save
        </Button>
      </Card>

      {/*
        A password, at last.
        `setPassword` has existed in src/lib/auth.ts since the first build with
        ZERO callers, while three documents told teachers to change their
        password "from Settings". Without it every teacher signs in by emailed
        magic link every single time — on a free Supabase project whose email
        delivery has never been load-tested. Forty teachers on a Monday is
        forty emails that may not arrive, with no fallback at all.
      */}
      <Card title="Password">
        <p className="text-sm text-muted">
          Set a password so you can sign in without waiting for an email. You can still use the
          emailed link whenever you prefer.
        </p>

        {passwordNotice ? <Callout tone="success">{passwordNotice}</Callout> : null}
        {passwordError ? <Callout tone="danger">{passwordError}</Callout> : null}

        <TextField
          label="New password"
          type="password"
          value={password}
          onChange={setPasswordValue}
          autoComplete="new-password"
          hint="At least 8 characters. Use something you will remember on a Monday morning."
        />
        <TextField
          label="Type it again"
          type="password"
          value={confirm}
          onChange={setConfirm}
          autoComplete="new-password"
          error={confirm !== '' && confirm !== password ? 'These do not match.' : undefined}
        />
        <Button
          loading={savingPassword}
          disabled={password.length < 8 || password !== confirm}
          onClick={() => void savePassword()}
        >
          Save password
        </Button>
      </Card>

      {/*
        Second factor.

        The Worker refuses a privileged action -- appointing an administrator,
        suspending a colleague, changing what the school spends -- when the
        account has a factor and has not used it this session
        (`requirePrivileged`, migration 0027). Before this card there was no
        way to enrol from inside LessonWell at all: SECURITY.md told the owner
        to enable TOTP in the Supabase dashboard, which turns it on for the
        project and enrols nobody. So the enforcement could not apply to a
        single account.

        That is also why enrolling is NOT demanded here. The rule is "if you
        have enrolled, use it", so an account with no factor keeps working
        exactly as before -- otherwise shipping the guard would have locked the
        owner out of their own administration area.
      */}
      <Card title="Second factor">
        {mfaNotice ? <Callout tone="success">{mfaNotice}</Callout> : null}
        {mfaError ? <Callout tone="danger">{mfaError}</Callout> : null}

        {factors.some((f) => f.verified) ? (
          <>
            <p>
              An authenticator app is set up on this account. Appointing an administrator,
              suspending a colleague or changing the school&rsquo;s AI limits will ask for a code.
            </p>
            <p className="text-sm text-muted">
              Signing in still works with your password alone. The code is asked for only when you
              change something that affects the whole school.
            </p>
            <Button
              variant="danger"
              loading={mfaBusy}
              onClick={() => {
                setMfaBusy(true);
                setMfaError(null);
                setMfaNotice(null);
                const verified = factors.find((f) => f.verified);
                void (verified ? removeMfaFactor(verified.id) : Promise.resolve())
                  .then(() => refreshFactors())
                  .then(() => setMfaNotice('The authenticator has been removed.'))
                  .catch((caught: unknown) =>
                    setMfaError(caught instanceof Error ? caught.message : 'Could not remove it.'),
                  )
                  .finally(() => setMfaBusy(false));
              }}
            >
              Remove the authenticator
            </Button>
          </>
        ) : enrolment ? (
          <div className="stack">
            <p>
              Scan this with an authenticator app &mdash; Google Authenticator, Authy, or the one
              built into your phone &mdash; then type the six-digit code it shows.
            </p>
            {/*
              The QR code arrives as an <svg> string from Supabase. Rendered as
              an image data URL rather than injected as HTML: nothing from a
              network response is ever put through innerHTML in this codebase.
            */}
            <img
              src={`data:image/svg+xml;base64,${btoa(enrolment.qrCode)}`}
              alt="Scan this code with your authenticator app"
              width={200}
              height={200}
            />
            <details>
              <summary className="text-sm text-muted">
                My app cannot scan a code
              </summary>
              <p className="text-sm">
                Type this secret into the app instead: <code>{enrolment.secret}</code>
              </p>
            </details>
            <TextField
              label="The six-digit code"
              value={mfaCode}
              onChange={setMfaCode}
              autoComplete="one-time-code"
              maxLength={6}
              hint="Six digits from your authenticator app." 
            />
            <div className="row-wrap">
              <Button
                variant="primary"
                loading={mfaBusy}
                disabled={mfaCode.trim().length !== 6}
                onClick={() => {
                  setMfaBusy(true);
                  setMfaError(null);
                  void confirmMfaEnrollment(enrolment.factorId, mfaCode.trim())
                    .then(() => {
                      setEnrolment(null);
                      setMfaCode('');
                      return refreshFactors();
                    })
                    .then(() =>
                      setMfaNotice('Set up. This session already counts as confirmed.'),
                    )
                    .catch((caught: unknown) =>
                      setMfaError(
                        caught instanceof Error ? caught.message : 'That code was not accepted.',
                      ),
                    )
                    .finally(() => setMfaBusy(false));
                }}
              >
                Confirm
              </Button>
              <Button
                variant="ghost"
                onClick={() => {
                  setEnrolment(null);
                  setMfaCode('');
                  setMfaError(null);
                }}
              >
                Cancel
              </Button>
            </div>
          </div>
        ) : (
          <>
            <p className="text-muted">
              Add an authenticator app, and LessonWell will ask for a code before anything that
              affects the whole school. Your own lessons and classes are never gated on it.
            </p>
            <Button
              loading={mfaBusy}
              onClick={() => {
                setMfaBusy(true);
                setMfaError(null);
                setMfaNotice(null);
                void startMfaEnrollment()
                  .then(setEnrolment)
                  .catch((caught: unknown) =>
                    setMfaError(
                      caught instanceof Error
                        ? caught.message
                        : 'Could not start. The school may not have authenticator apps enabled.',
                    ),
                  )
                  .finally(() => setMfaBusy(false));
              }}
            >
              Set up an authenticator app
            </Button>
          </>
        )}
      </Card>

      <Card title="Morning reminder">
        {pushState === 'unsupported' ? (
          <Callout tone="info">
            This browser does not support notifications. Today works normally without them.
          </Callout>
        ) : pushState === 'unconfigured' ? (
          <Callout tone="info">
            Reminders have not been configured for this school yet.
          </Callout>
        ) : pushState === 'denied' ? (
          <Callout tone="warning">
            Notifications are blocked for this site in your browser settings. Today still works —
            reminders are only a convenience.
          </Callout>
        ) : pushState === 'on' ? (
          <>
            <p>A reminder opens Today at {reminderTime} on your teaching days.</p>
            <p className="text-sm text-muted">
              It is skipped on holidays and non-teaching days, and sent once per day however many
              devices you use.
            </p>
            <Button loading={busy} onClick={() => void disableReminders()}>
              Turn off reminders
            </Button>
          </>
        ) : (
          <>
            <TextField
              label="Remind me at"
              type="time"
              value={reminderTime}
              onChange={setReminderTime}
            />
            <Button variant="primary" loading={busy} onClick={() => void enableReminders()}>
              Turn on morning reminders
            </Button>
          </>
        )}
      </Card>

      <Card title="This device">
        <p className="text-muted">
          Signing out removes every lesson downloaded to this device for your account. That is
          deliberate: a staffroom phone should not keep your material after you leave.
        </p>
        <Button variant="danger" onClick={() => void signOut()}>
          Sign out
        </Button>
      </Card>
    </div>
  );
}

/**
 * The push API wants an ArrayBuffer-backed view and VAPID keys arrive
 * base64url-encoded. The buffer is allocated explicitly so the resulting view is
 * typed as ArrayBuffer rather than ArrayBufferLike, which `subscribe` requires.
 */
function urlBase64ToUint8Array(base64: string): Uint8Array<ArrayBuffer> {
  const padded = `${base64}${'='.repeat((4 - (base64.length % 4)) % 4)}`
    .replace(/-/g, '+')
    .replace(/_/g, '/');
  const raw = atob(padded);
  const buffer = new ArrayBuffer(raw.length);
  const output = new Uint8Array(buffer);
  for (let i = 0; i < raw.length; i += 1) output[i] = raw.charCodeAt(i);
  return output;
}
