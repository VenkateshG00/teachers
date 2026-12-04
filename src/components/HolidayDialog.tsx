/**
 * Marking one date as a holiday, an event or a non-teaching day.
 *
 * WHY IT LIVES IN `components/` RATHER THAN IN A SCREEN. It is needed behind
 * both doors. A teacher sees it in the Planner, where a holiday explains why a
 * day has no periods; the school office needs it because declaring that
 * tomorrow is a local holiday is the principal's job, not a teacher's.
 *
 * It used to be a private function inside src/screens/Planner.tsx, which made
 * the office's only route to it an import of the whole Planner -- a teacher
 * screen, which would have dragged the planner into the office's chunk and
 * which tests/unit/bundle-split.test.ts forbids for that reason. Moving the
 * dialog is the smaller change and the honest one: it was never specific to the
 * Planner.
 *
 * `POST /api/calendar` checks `requireAdmin`, so a teacher who somehow reaches
 * this gets a clear refusal from the server rather than a silent no-op.
 */

import { useState } from 'react';
import type { ReactNode } from 'react';
import { Button, Callout, Dialog, SelectField, TextField } from './ui.js';
import { CALENDAR_DAY_KINDS } from '../../shared/day.js';

export function HolidayDialog({
  date,
  busy,
  error,
  onClose,
  onSubmit,
}: {
  readonly date: string | null;
  readonly busy: boolean;
  readonly error: string | null;
  readonly onClose: () => void;
  readonly onSubmit: (date: string, kind: string, label: string) => void | Promise<void>;
}): ReactNode {
  const [kind, setKind] = useState<string>(CALENDAR_DAY_KINDS[0]);
  const [label, setLabel] = useState('');

  if (!date) return null;

  return (
    <Dialog title={`Mark ${date}`} open onClose={onClose}>
      {error ? <Callout tone="danger">{error}</Callout> : null}
      <Callout tone="info">
        A holiday or non-teaching day removes that day&apos;s periods from the week and from
        Today. An event leaves the timetable as it is.
      </Callout>
      <SelectField
        label="Kind of day"
        value={kind}
        options={CALENDAR_DAY_KINDS.map((k) => ({ value: k, label: k.replace(/_/g, ' ') }))}
        onChange={setKind}
      />
      <TextField
        label="What to call it"
        value={label}
        onChange={setLabel}
        hint="Shown on the day, for example “Sankranti” or “Sports day”."
      />
      <div className="row-wrap">
        <Button
          variant="primary"
          loading={busy}
          disabled={!label.trim()}
          onClick={() => void onSubmit(date, kind, label.trim())}
        >
          Save
        </Button>
        <Button variant="ghost" onClick={onClose}>
          Cancel
        </Button>
      </div>
    </Dialog>
  );
}
