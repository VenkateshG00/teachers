/**
 * Arriving from an emailed link: "is this you?", or why it did not work.
 *
 * Nobody is signed in by a link until they press the button naming the account.
 * The reasons are at `inspectAuthLink` in src/lib/auth.ts.
 */

import { useState } from 'react';
import type { ReactNode } from 'react';
import { useAppState } from '../lib/app-state.js';
import type { LinkProblem } from '../lib/auth-links.js';
import { Button, Callout } from '../components/ui.js';

const PROBLEMS: Record<LinkProblem, string> = {
  expired:
    'That link has expired or has already been used. If you have a password, sign in with it. If not, ask your school office to find you in the staff list. If it says “Invited”, they need to press “Revoke invite” and invite you again; if it says “Active”, they can press “Reset password”. Either one emails you a new link.',
  other_browser:
    'That link could not sign you in here. A sign-in link works once, and only in the browser it was requested from. Open LessonWell in that browser, or ask for a new link from this one.',
  unsupported:
    'That kind of link cannot sign you in to LessonWell. Sign in with your password, or ask your school office for help.',
};

export function AuthLinkScreen(): ReactNode {
  const { config, authLink, acceptAuthLink, dismissAuthLink } = useAppState();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!authLink) return null;

  const accept = async (): Promise<void> => {
    setError(null);
    setBusy(true);
    try {
      await acceptAuthLink();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Could not use that link just now.');
    } finally {
      setBusy(false);
    }
  };

  const { signedInEmail } = authLink;

  return (
    <div className="auth-screen">
      <div className="auth-card stack">
        <h1>{config?.appName ?? 'LessonWell'}</h1>

        {authLink.kind === 'problem' ? (
          <>
            <Callout tone="warning">{PROBLEMS[authLink.reason]}</Callout>
            {signedInEmail ? (
              <p className="text-muted">You are still signed in as {signedInEmail}.</p>
            ) : null}
            <Button variant="primary" block onClick={() => void dismissAuthLink()}>
              {signedInEmail ? 'Continue to LessonWell' : 'Go to sign in'}
            </Button>
          </>
        ) : (
          <>
            <p>
              This {authLink.type === 'invite' ? 'invitation' : 'password reset'} link is for{' '}
              <strong>{authLink.email}</strong>.
            </p>
            <p className="text-muted">
              Continue only if that is your email address. You will choose a password next.
            </p>
            {signedInEmail ? (
              <Callout tone="warning">
                {signedInEmail} is signed in on this device. Continuing signs them out here and
                removes their downloaded lessons from this device.
              </Callout>
            ) : null}
            {error ? <Callout tone="danger">{error}</Callout> : null}
            <Button variant="primary" block loading={busy} onClick={() => void accept()}>
              Continue as {authLink.email}
            </Button>
            <Button variant="ghost" block disabled={busy} onClick={() => void dismissAuthLink()}>
              {signedInEmail ? `Stay signed in as ${signedInEmail}` : 'This is not me'}
            </Button>
          </>
        )}
      </div>
    </div>
  );
}
