/** The teacher's own settings: name, language, reminders, and sign-out. */

import { useCallback, useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { api, ApiClientError } from '../lib/api.js';
import {
  setPassword,
  sendPasswordResetEmail,
  listMfaFactors,
  startMfaEnrollment,
  confirmMfaEnrollment,
  removeMfaFactor,
} from '../lib/auth.js';
import type { MfaEnrollment } from '../lib/auth.js';
import { useAppState, useMe } from '../lib/app-state.js';
import {
  Badge, Button, Callout, Card, Loading, SelectField, SkeletonLines, TextField,
} from '../components/ui.js';
import { CHAT_AI_PROVIDER_LABELS, ROLE_LABELS, LANGUAGES, LANGUAGE_LABELS, LIMITS } from '../../shared/constants.js';
import type { Language } from '../../shared/constants.js';
import { getPublicConfig } from '../lib/auth.js';
import { formatBytes } from '../lib/format.js';
import { LocationPicker } from '../components/LocationPicker.js';
import { currentEndpoint, thisDevice } from './push-device.js';

export function SettingsScreen(): ReactNode {
  const { signOut, refresh, config } = useAppState();
  const me = useMe();
  const [displayName, setDisplayName] = useState(me.user.displayName);
  const [language, setLanguage] = useState<Language>(me.user.preferredLanguage);
  const [busy, setBusy] = useState(false);
  const [home, setHome] = useState({
    latitude: me.user.homeLatitude,
    longitude: me.user.homeLongitude,
    label: me.user.homeLocationLabel,
  });
  const [homeBusy, setHomeBusy] = useState(false);
  const [homeError, setHomeError] = useState<string | null>(null);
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

  /**
   * "Forgot it on another device" / "just want a fresh one" / "want to prove
   * the reset path works before I am the one locked out".
   *
   * Different from `savePassword` above, which needs the OLD password typed
   * into a form (nothing to type if that is exactly the thing forgotten), and
   * different from the magic link on the sign-in screen, which only works
   * signed OUT. This sends the account's own email a reset link while already
   * signed in, so it is reachable the moment a teacher realises the password
   * they are about to set on a new phone is not the one they actually use.
   */
  const [resetSending, setResetSending] = useState(false);
  const [resetNotice, setResetNotice] = useState<string | null>(null);
  const [resetError, setResetError] = useState<string | null>(null);

  const sendReset = async (): Promise<void> => {
    setResetSending(true);
    setResetError(null);
    setResetNotice(null);
    try {
      await sendPasswordResetEmail();
      setResetNotice(
        `A reset link is on its way to ${me.user.email}. Open it on this device or another, confirm the account, and choose a new password. It works once.`,
      );
    } catch (caught) {
      setResetError(
        caught instanceof Error ? caught.message : 'Could not send a reset link just now.',
      );
    } finally {
      setResetSending(false);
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

  /* -------------------------------------------------------- the teacher's own Groq key */
  const aiKeyLabel = CHAT_AI_PROVIDER_LABELS.groq;
  const aiKeyPath = '/api/me/ai-key?provider=groq';
  const [aiKey, setAiKey] = useState<AiKeyStatus | null>(null);
  const [aiKeyLoad, setAiKeyLoad] = useState<'loading' | 'ready' | 'unconfigured' | 'offline' | 'failed'>(
    'loading',
  );
  const [aiKeyInput, setAiKeyInput] = useState('');
  const [aiKeyEditing, setAiKeyEditing] = useState(false);
  const [aiKeyBusy, setAiKeyBusy] = useState(false);
  const [aiKeyNotice, setAiKeyNotice] = useState<string | null>(null);
  const [aiKeyError, setAiKeyError] = useState<string | null>(null);
  /* The server's own message for the key field, kept apart from the card-level
     error so a rejected key is shown ON the input the teacher must correct. */
  const [aiKeyFieldError, setAiKeyFieldError] = useState<string | undefined>(undefined);

  const loadAiKey = useCallback(async (): Promise<void> => {
    setAiKeyLoad('loading');
    try {
      const status = await api.get<AiKeyStatus>(aiKeyPath);
      setAiKey(status);
      setAiKeyLoad('ready');
    } catch (caught) {
      /*
       * Three outcomes that are not the same thing, and were treated as one in
       * an earlier card: the school has not switched the feature on, the phone
       * is on a dead staffroom connection, or the call genuinely failed. Only
       * the last one is worth a "try again"; offering the form in the first
       * case would be a control that cannot work.
       */
      if (caught instanceof ApiClientError && caught.code === 'feature_not_configured') {
        setAiKeyLoad('unconfigured');
      } else if (caught instanceof ApiClientError && caught.code === 'offline') {
        setAiKeyLoad('offline');
      } else {
        setAiKeyLoad('failed');
      }
    }
  }, [aiKeyPath]);

  useEffect(() => {
    void loadAiKey();
  }, [loadAiKey]);

  /**
   * Saves the teacher’s own provider key.
   *
   * The input is cleared the instant the save succeeds, for the same reason the
   * Password card above clears itself: a credential left sitting in a form on a
   * shared staffroom machine is exactly what this must not cause. Nothing here
   * ever puts the key back on screen — the response carries only the last four
   * characters, and that is all this card has to show.
   */
  const saveAiKey = async (): Promise<void> => {
    setAiKeyBusy(true);
    setAiKeyError(null);
    setAiKeyNotice(null);
    setAiKeyFieldError(undefined);
    try {
      const saved = await api.post<AiKeyStatus>('/api/me/ai-key', {
        provider: 'groq',
        apiKey: aiKeyInput.trim(),
      });
      setAiKeyInput('');
      setAiKeyEditing(false);
      setAiKey((status) => ({ ...status, ...saved, configured: true }));
      setAiKeyLoad('ready');
      setAiKeyNotice(`Saved. LessonWell will try your key first when using ${aiKeyLabel}.`);
    } catch (caught) {
      if (caught instanceof ApiClientError && caught.code === 'validation_failed') {
        setAiKeyFieldError(caught.fields.apiKey ?? `Check that you copied the complete ${aiKeyLabel} key.`);
      } else if (caught instanceof ApiClientError && caught.code === 'offline') {
        setAiKeyError('You are offline. Your key has not been sent anywhere — try again when you reconnect.');
      } else if (caught instanceof ApiClientError && caught.code === 'feature_not_configured') {
        setAiKeyLoad('unconfigured');
      } else {
        setAiKeyError(caught instanceof Error ? caught.message : 'Could not save that key.');
      }
    } finally {
      setAiKeyBusy(false);
    }
  };

  const removeAiKey = async (): Promise<void> => {
    setAiKeyBusy(true);
    setAiKeyError(null);
    setAiKeyNotice(null);
    setAiKeyFieldError(undefined);
    try {
      await api.delete(aiKeyPath);
      setAiKey((status) => ({
        ...status, configured: false, hint: null, provider: null, updatedAt: null,
      }));
      setAiKeyInput('');
      setAiKeyEditing(false);
      setAiKeyNotice(`${aiKeyLabel} key removed.`);
    } catch (caught) {
      if (caught instanceof ApiClientError && caught.code === 'offline') {
        setAiKeyError('You are offline. The key is still saved — try again when you reconnect.');
      } else {
        setAiKeyError(caught instanceof Error ? caught.message : 'Could not remove that key.');
      }
    } finally {
      setAiKeyBusy(false);
    }
  };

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
    // About THIS browser: another device being on says nothing about this one.
    void Promise.all([
      api.get<{ subscriptions: { endpoint: string; reminder_time: string }[] }>('/api/push/status'),
      currentEndpoint(),
    ])
      .then(([status, endpoint]) => {
        const mine = thisDevice(status.subscriptions, endpoint);
        if (mine) setReminderTime(mine.reminder_time.slice(0, 5));
        setPushState(mine ? 'on' : 'off');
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

  /**
   * A teacher's own second location for the header weather, beside the
   * school's (set by the office — see `LocationCard`, src/screens/Admin.tsx).
   * Personal, so this patches `/api/me`, never the workspace.
   */
  const saveHome = async (patch: {
    latitude: number | null;
    longitude: number | null;
    label: string;
  }): Promise<void> => {
    setHomeBusy(true);
    setHomeError(null);
    try {
      await api.patch('/api/me', {
        homeLatitude: patch.latitude,
        homeLongitude: patch.longitude,
        homeLocationLabel: patch.label,
      });
      setHome(patch);
      await refresh();
    } catch (caught) {
      setHomeError(caught instanceof Error ? caught.message : 'Could not save.');
    } finally {
      setHomeBusy(false);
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
      try {
        await api.post('/api/push/subscribe', {
          endpoint: json.endpoint,
          keys: json.keys,
          reminderTime,
        });
      } catch (caught) {
        // This subscription cannot be used; dropping it means the next try gets
        // a new one.
        if (caught instanceof ApiClientError && caught.code === 'already_exists') {
          await subscription.unsubscribe();
          throw new Error('Could not turn on reminders. Please try once more.', { cause: caught });
        }
        throw caught;
      }
      setPushState('on');
      setNotice('Morning reminders are on for this device.');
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
      // Always name this device: without an endpoint the server removes them all.
      // The row goes first, so a failed request leaves something to retry.
      if (subscription) {
        await api.delete(`/api/push/subscribe?endpoint=${encodeURIComponent(subscription.endpoint)}`);
        await subscription.unsubscribe();
      }
      setPushState('off');
      setNotice('Reminders are off on this device.');
    } catch {
      setError('Could not turn reminders off.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="stack workspace-form">
      <header className="row-wrap">
        <h1>Settings</h1>
        <a href="#ai-keys" className="btn btn-ghost">Manage AI keys</a>
      </header>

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

      <Card title="Home location">
        <p className="text-muted">
          Your own second location for the weather beside your greeting — separate from the
          school&rsquo;s, and visible only to you. Optional.
        </p>
        {homeError ? <Callout tone="danger">{homeError}</Callout> : null}
        <LocationPicker
          latitude={home.latitude}
          longitude={home.longitude}
          locationLabel={home.label}
          busy={homeBusy}
          onPick={(latitude, longitude, label) => void saveHome({ latitude, longitude, label })}
          onClear={() => void saveHome({ latitude: null, longitude: null, label: '' })}
        />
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

        {/*
          Not a second form to fill in -- the one thing this needs is already
          known (the account's own email), which is the whole point: it is for
          the moment the password itself is what is missing.
        */}
        <div className="stack-sm" style={{ marginTop: 'var(--space-4)' }}>
          <p className="text-sm text-muted">Forgotten your current password?</p>
          {resetNotice ? <Callout tone="success">{resetNotice}</Callout> : null}
          {resetError ? <Callout tone="danger">{resetError}</Callout> : null}
          <Button variant="ghost" loading={resetSending} onClick={() => void sendReset()}>
            Email me a reset link
          </Button>
        </div>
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

      {/* The target of "Manage AI keys" above. */}
      <div id="ai-keys">
        <Card title="Your own Groq key">
          {aiKeyLoad === 'loading' ? (
            <Loading label="Checking" />
          ) : aiKeyLoad === 'unconfigured' ? (
            <Callout tone="info">
              Your own AI key is not switched on for this school yet. The assistant still works on the
              school&rsquo;s shared allowance.
            </Callout>
          ) : aiKeyLoad === 'offline' ? (
            <Callout tone="info">
              You are offline, so this cannot be checked right now. Nothing is lost &mdash; open
              Settings again when you reconnect.
            </Callout>
          ) : aiKeyLoad === 'failed' ? (
            <>
              <Callout tone="warning">Could not check whether you have a key set.</Callout>
              <Button loading={aiKeyBusy} onClick={() => void loadAiKey()}>
                Try again
              </Button>
            </>
          ) : (
            <>
              <p className="text-sm text-muted">
                Optional. Add a key from console.groq.com to use your own Groq account. Provider usage
                limits and any school caps still apply.
              </p>

              {aiKeyNotice ? <Callout tone="success">{aiKeyNotice}</Callout> : null}
              {aiKeyError ? <Callout tone="danger">{aiKeyError}</Callout> : null}

              {aiKey?.configured && !aiKeyEditing ? (
                <>
                  {/* The last four characters are all the server will ever
                      return, and all a teacher needs to recognise which key
                      this is. */}
                  <p>
                    Set on {formatKeyDate(aiKey.updatedAt)} &middot; ending {aiKey.hint ?? '····'}
                  </p>
                  <div className="row-wrap">
                    <Button
                      disabled={aiKeyBusy}
                      onClick={() => {
                        setAiKeyEditing(true);
                        setAiKeyError(null);
                        setAiKeyNotice(null);
                        setAiKeyFieldError(undefined);
                      }}
                    >
                      Replace
                    </Button>
                    <Button variant="danger" loading={aiKeyBusy} onClick={() => void removeAiKey()}>
                      Remove
                    </Button>
                  </div>
                </>
              ) : (
                <>
                  <TextField
                    label={`Your ${aiKey?.configured ? 'new ' : ''}${aiKeyLabel} API key`}
                    type="password"
                    value={aiKeyInput}
                    onChange={(value) => {
                      setAiKeyInput(value);
                      setAiKeyFieldError(undefined);
                    }}
                    // Never offer to remember or refill a credential of this kind,
                    // and never let it be read over a shoulder in a staffroom.
                    autoComplete="off"
                    error={aiKeyFieldError}
                    hint={`LessonWell checks the key with ${aiKeyLabel} before saving it.`}
                  />
                  <p className="text-sm text-muted">
                    Once saved, the key cannot be read back &mdash; not by you, not by the office, not
                    by the head of the school. Only the last four characters are ever shown again.
                    {aiKey?.configured ? ' Saving this replaces the key you have now.' : ''}
                  </p>
                  <div className="row-wrap">
                    <Button
                      variant="primary"
                      loading={aiKeyBusy}
                      disabled={aiKeyInput.trim() === ''}
                      onClick={() => void saveAiKey()}
                    >
                      {aiKey?.configured ? 'Save the new key' : 'Save my key'}
                    </Button>
                    {aiKey?.configured ? (
                      <Button
                        variant="ghost"
                        disabled={aiKeyBusy}
                        onClick={() => {
                          setAiKeyEditing(false);
                          setAiKeyInput('');
                          setAiKeyFieldError(undefined);
                        }}
                      >
                        Cancel
                      </Button>
                    ) : null}
                  </div>
                </>
              )}
            </>
          )}
        </Card>
      </div>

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
            <p>This device gets a reminder to open Today at {reminderTime} on your teaching days.</p>
            <p className="text-sm text-muted">
              It is skipped on holidays and non-teaching days. Each device is turned on and off
              separately, and gets one reminder a day.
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

      <AttachmentsPanel />
    </div>
  );
}

/**
 * Every file uploaded against this account, across every lesson.
 *
 * WHY THIS EXISTS. `upload-url` (worker/routes/resources.ts) creates the
 * `attachments` row before the bytes are sent, and nothing confirms the
 * upload afterwards. On a weak connection -- the case this product is built
 * for -- a dropped PUT or a closed tab leaves a row with no object behind it,
 * counting against the 500-file ceiling with no way to see or clear it. The
 * lesson editor's own `Attachments` component only ever shows one lesson's
 * own files, by id, from its own saved list -- it has no way to surface a
 * row that never made it onto any lesson. `GET /api/attachments` (no
 * `lessonId`) has existed since that defect was written up, with no caller
 * until this panel.
 */
function AttachmentsPanel(): ReactNode {
  interface Attachment {
    readonly id: string;
    readonly lesson_id: string | null;
    readonly original_name: string;
    readonly content_type: string;
    readonly size_bytes: number;
    readonly created_at: string;
  }
  const [files, setFiles] = useState<Attachment[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [removingId, setRemovingId] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(async (): Promise<void> => {
    try {
      // `/api/attachments` caps a page at `LIMITS.pageSize` (100); the quota
      // this panel reports against is 500, so one page cannot show them all.
      const page = 100;
      const rows: Attachment[] = [];
      for (let offset = 0; offset < LIMITS.attachmentsPerLesson * 50; offset += page) {
        const response = await api.get<{ attachments: Attachment[] }>(
          `/api/attachments?limit=${page}&offset=${offset}`,
        );
        rows.push(...response.attachments);
        if (response.attachments.length < page) break;
      }
      setFiles(rows);
      setError(null);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Could not load your files.');
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const remove = async (id: string): Promise<void> => {
    setRemovingId(id);
    setNotice(null);
    try {
      await api.delete(`/api/attachments/${id}`);
      await load();
      setNotice('Removed.');
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Could not remove that file.');
    } finally {
      setRemovingId(null);
    }
  };

  const quota = LIMITS.attachmentsPerLesson * 50;
  const orphaned = files?.filter((f) => f.lesson_id === null).length ?? 0;

  return (
    <Card title="Your uploaded files">
      <p className="text-muted">
        Every file attached to a lesson, across your whole account. A file a lesson no longer
        points to still counts against your {quota}-file limit; remove it here to free the space.
      </p>
      {error ? <Callout tone="danger">{error}</Callout> : null}
      {notice ? <Callout tone="success">{notice}</Callout> : null}
      {files === null ? (
        <SkeletonLines count={3} />
      ) : files.length === 0 ? (
        <Callout tone="info">Nothing uploaded yet.</Callout>
      ) : (
        <>
          <p className="text-sm text-muted">
            {files.length} of {quota} used
            {orphaned > 0 ? `, ${orphaned} not attached to any lesson` : ''}.
          </p>
          <ul className="stack-sm staff-roster">
            {files.map((f) => (
              <li key={f.id} className="row-between">
                <div className="stack-sm">
                  <p>
                    {f.original_name || 'Untitled file'}{' '}
                    {f.lesson_id === null ? <Badge tone="warning">Not attached to any lesson</Badge> : null}
                  </p>
                  <p className="text-sm text-muted">
                    {formatBytes(f.size_bytes)} · {formatKeyDate(f.created_at)}
                  </p>
                </div>
                <Button
                  size="sm"
                  variant="ghost"
                  loading={removingId === f.id}
                  onClick={() => void remove(f.id)}
                >
                  Remove
                </Button>
              </li>
            ))}
          </ul>
        </>
      )}
    </Card>
  );
}

/**
 * What `GET /api/me/ai-key` returns.
 *
 * `hint` is the last four characters of the key and nothing more. The key
 * itself is never returned by any endpoint, so there is nothing else here that
 * could be rendered by mistake.
 */
interface AiKeyStatus {
  readonly configured: boolean;
  readonly hint: string | null;
  readonly provider: 'groq' | null;
  readonly updatedAt: string | null;
}


/** A date a teacher reads, not an ISO timestamp. */
function formatKeyDate(iso: string | null): string {
  if (!iso) return 'an earlier day';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return 'an earlier day';
  return date.toLocaleDateString(undefined, { day: 'numeric', month: 'long' });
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
