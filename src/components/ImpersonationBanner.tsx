/**
 * The one thing that must be impossible to miss while an administrator is
 * signed in as a teacher: a real, working session, not a preview (see
 * `beginImpersonation`, src/lib/auth.ts, and the route it calls,
 * worker/routes/admin.ts).
 *
 * Rendered as a sibling of `<App />`, not inside it (src/main.tsx), so it
 * shows above every phase and every door -- the teacher shell, the office,
 * the suspended and not-a-member screens, all of them -- without App.tsx
 * needing a copy of this check in each of its many early returns.
 * `position: sticky` rather than `fixed`: the rest of the page simply flows
 * below it, so no screen needs extra top padding to avoid sitting under it.
 */

import { useState } from 'react';
import type { ReactNode } from 'react';
import { useAppState } from '../lib/app-state.js';
import { Button } from './ui.js';

export function ImpersonationBanner(): ReactNode {
  const { impersonating, stopImpersonating } = useAppState();
  const [busy, setBusy] = useState(false);
  if (!impersonating) return null;

  return (
    <div className="impersonation-banner" role="alert">
      <span>
        Signed in as <strong>{impersonating.displayName || 'this teacher'}</strong>. Everything
        done now is recorded as their own action.
      </span>
      <Button
        size="sm"
        variant="danger"
        loading={busy}
        onClick={() => {
          setBusy(true);
          void stopImpersonating().finally(() => setBusy(false));
        }}
      >
        Stop impersonating
      </Button>
    </div>
  );
}
