/**
 * The school timetable: the office entering one teacher's week for her.
 *
 * WHY THIS SCREEN EXISTS. Everything underneath it already shipped — migration
 * 0019's admin policies, `resolveOwner` in worker/routes/schedule.ts, the
 * `teacherId` field on the slot and class schemas, the `teacherId` query
 * parameter on the schedule, slot and class lists — and nothing called any of
 * it. `grep -rn "teacherId" src/` returned nothing, so the only way a period
 * reached a teacher's Planner was that teacher importing her own spreadsheet.
 * Forty teachers each doing their own data entry is the obstacle the notes call
 * the largest one to a school adopting this at all.
 *
 * WHOSE ROW IS THIS. Every read and every write here names the teacher
 * explicitly, and every row shown says whose it is. That is not politeness:
 * 0019 widened what an administrator may SEE without widening the queries that
 * read it, and five high-severity bugs came out of the gap — merged weeks that
 * looked like duplicates, exceptions owned by the office and therefore visible
 * to nobody, an export that would have re-imported the whole school onto one
 * person. A screen that can act for somebody else must never leave "for whom"
 * implicit, so `selected` is in the dependency list of the loader, in the
 * heading, in every payload, and checked against `owner_id` on the way back.
 *
 * WHAT IT EDITS. The recurring rules in `schedule_slots`, not single dates. A
 * cancellation or a one-day move belongs to the teacher who is actually in the
 * classroom and stays in Planner ("Change this period"); the office's job is
 * the weekly grid.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { api } from '../lib/api.js';
import { useMe } from '../lib/app-state.js';
import { OFFICE_PREFIX } from '../lib/door.js';
import { Link, useNavigate, useRoute } from '../lib/router.js';
import {
  Badge, Button, Callout, Card, Dialog, EmptyState, SelectField, SkeletonLines, TextField,
} from '../components/ui.js';
import { ROLE_LABELS, WEEKDAYS, WEEKDAY_LABELS, canAdminister } from '../../shared/constants.js';
import type { Role, Weekday } from '../../shared/constants.js';
import { formatTimeLabel } from '../../shared/time.js';

/** A membership as `GET /api/admin/teachers` returns it: snake_case, unchanged. */
interface Member {
  id: string;
  user_id: string | null;
  invited_email: string | null;
  role: Role;
  status: 'invited' | 'active' | 'suspended';
  /** From `profiles`, for a member who has accepted. Null until then. */
  display_name: string | null;
}

/**
 * A slot as `GET /api/slots` returns it.
 *
 * `owner_id` is read, not ignored. It is in `SLOT_FIELDS` precisely because its
 * absence meant a listing could not say whose period each row was, and an
 * edit-by-id then acted on an arbitrary teacher.
 */
interface Slot {
  id: string;
  owner_id: string;
  weekday: Weekday;
  start_time: string;
  end_time: string;
  class_id: string;
  subject_id: string;
  period_label: string;
  room: string | null;
  active_from: string | null;
  active_until: string | null;
}

/** `grade`, not `grade_label` — see CLASS_FIELDS in worker/routes/curriculum.ts. */
interface ClassRow {
  id: string;
  name: string;
  grade: string;
  section: string;
  subject_id: string;
  owner_id: string;
  archived: boolean;
}

interface Subject {
  id: string;
  name: string;
  /** 'shared' is the school catalogue; 'private' belongs to one teacher. */
  visibility: 'shared' | 'private';
}

/**
 * What a member is called in a picker.
 *
 * `display_name` first, because `invited_email` is NULLED the moment an
 * invitation is accepted (`app_claim_invitation`, 0008) and `memberships`
 * carries no name. So every ACTIVE member -- exactly the people the office
 * needs to act on -- read as "unnamed member", and this picker was a list of
 * identical entries. The name now comes from `profiles` via
 * `GET /api/admin/teachers`.
 *
 * The email remains the fallback for somebody who has been invited and not yet
 * accepted: they have a name nowhere, because they have no account yet.
 */
function memberLabel(member: Member): string {
  const who = member.display_name ?? member.invited_email ?? 'an account with no name yet';
  return `${who} · ${ROLE_LABELS[member.role]}`;
}

function classLabel(row: ClassRow): string {
  return `${row.section ? `Class ${row.grade} ${row.section}` : `Class ${row.grade}`}${row.archived ? ' — archived' : ''}`;
}

export function AdminTimetableScreen(): ReactNode {
  const me = useMe();
  const route = useRoute();
  const navigate = useNavigate();
  const isAdmin = canAdminister(me.membership.role);

  const [members, setMembers] = useState<Member[]>([]);
  /**
   * Whose week is on screen. The empty string means nobody is chosen yet, and
   * NOT "mine" — defaulting to the caller would make the most dangerous screen
   * in the application open already pointed at somebody.
   */
  const [selected, setSelected] = useState(() => route.search.get('teacher') ?? '');

  const [slots, setSlots] = useState<Slot[]>([]);
  const [classes, setClasses] = useState<ClassRow[]>([]);
  const [subjects, setSubjects] = useState<Subject[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [addFor, setAddFor] = useState<Weekday | null>(null);
  const [editing, setEditing] = useState<Slot | null>(null);
  const [classDialog, setClassDialog] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  /* Only a member who can actually own a row. An invited member has no user_id
     yet, so there is nothing for a period to belong to; a suspended one cannot
     read what we would write. Both are listed below as text instead, so the
     office is told why a colleague is missing rather than left looking. */
  const assignable = useMemo(
    () => members.filter((m) => m.status === 'active' && m.user_id !== null),
    [members],
  );
  const notYetAssignable = useMemo(
    () => members.filter((m) => m.status !== 'active' || m.user_id === null),
    [members],
  );
  const selectedMember = useMemo(
    () => assignable.find((m) => m.user_id === selected) ?? null,
    [assignable, selected],
  );

  /*
   * A `?teacher=` id that is not actually selectable is cleared, with a reason.
   *
   * `selected` comes straight from the URL, so a bookmarked or shared link can
   * name somebody who has since been suspended, or who was only ever invited,
   * or who belongs to another workspace. The week still loaded for them, while
   * `selectedMember` stayed null -- and both "Add a period" and "Add a class"
   * only RENDER their dialog when `selectedMember` is set, so those two
   * buttons did nothing at all, silently, on every press.
   *
   * Worse for a suspended teacher: existing rows could still be edited and
   * deleted from this screen while nothing could be added, so it half-worked
   * for somebody who is meant to be out of scope.
   */
  useEffect(() => {
    if (!selected || members.length === 0) return;
    if (assignable.some((m) => m.user_id === selected)) return;
    const known = members.find((m) => m.user_id === selected);
    setSelected('');
    setError(
      known
        ? `${memberLabel(known)} cannot be given periods: ${
            known.status === 'suspended'
              ? 'the account is suspended.'
              : 'the invitation has not been accepted yet.'
          } Choose somebody else.`
        : 'That link names somebody who is not on the staff list. Choose a teacher.',
    );
  }, [selected, members, assignable]);

  const loadMembers = useCallback(async (): Promise<void> => {
    if (!isAdmin) return;
    try {
      const response = await api.get<{ teachers: Member[] }>('/api/admin/teachers');
      setMembers(response.teachers);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Could not list the staff.');
    }
  }, [isAdmin]);

  useEffect(() => {
    void loadMembers();
  }, [loadMembers]);

  /**
   * One teacher's week.
   *
   * `teacherId` is on all three requests, including the case where the
   * administrator has chosen their own account: `resolveOwner` collapses that
   * to the caller anyway, and a conditional parameter is a branch that can be
   * got wrong later. The classes are hers too — a period needs a class the
   * TEACHER owns, because `classes_select_own` is `owner_id = auth.uid()` and a
   * class owned by the office would leave her Planner showing a period whose
   * class cannot be resolved.
   */
  const requestRef = useRef(0);

  const load = useCallback(async (): Promise<void> => {
    if (!selected) {
      setSlots([]);
      setClasses([]);
      return;
    }
    /*
     * Newest request wins.
     *
     * Switching teachers twice quickly could otherwise leave teacher A's
     * periods AND classes in state while the heading says B: the first
     * response arrives last and overwrites the second. The screen would then
     * flag every row "Belongs to another teacher" and offer B's dialogs
     * stocked with A's classes -- honest, but it looks broken with no way back
     * but a refresh.
     */
    const ticket = (requestRef.current += 1);
    setLoading(true);
    setError(null);
    try {
      const [slotResponse, classResponse, subjectResponse] = await Promise.all([
        api.get<{ slots: Slot[] }>(`/api/slots?teacherId=${selected}`),
        // `limit` must be at most LIMITS.pageSize (100); asking for more is a 400.
        api.get<{ classes: ClassRow[] }>(`/api/classes?teacherId=${selected}&limit=100`),
        /*
         * Subjects are NOT teacher-scoped here, and cannot be: `GET
         * /api/subjects` returns the shared catalogue plus the CALLER's own
         * private subjects, with no teacherId parameter. So a subject this
         * teacher invented privately will not appear in the picker. The
         * callout below says so, rather than letting the office wonder.
         */
        api.get<{ subjects: Subject[] }>('/api/subjects?limit=100'),
      ]);
      if (ticket !== requestRef.current) return;
      setSlots(slotResponse.slots);
      /*
       * Archived classes are kept, not filtered out.
       *
       * The edit dialog seeds its class picker from `slot.class_id`; with
       * archived rows removed, a period on an archived class had no matching
       * option and the dialog rendered as though it had lost her class. They
       * are marked instead, in `classLabel`.
       */
      setClasses(classResponse.classes);
      setSubjects(subjectResponse.subjects);
    } catch (caught) {
      if (ticket !== requestRef.current) return;
      setError(caught instanceof Error ? caught.message : 'Could not load that timetable.');
    } finally {
      if (ticket === requestRef.current) setLoading(false);
    }
  }, [selected]);

  useEffect(() => {
    void load();
  }, [load]);

  /** One wrapper per change, so each reloads the week and reports its own failure. */
  const act = async (work: () => Promise<unknown>): Promise<boolean> => {
    setBusy(true);
    setActionError(null);
    try {
      await work();
      await load();
      return true;
    } catch (caught) {
      setActionError(caught instanceof Error ? caught.message : 'Could not save that change.');
      return false;
    } finally {
      setBusy(false);
    }
  };

  const chooseTeacher = (userId: string): void => {
    setSelected(userId);
    setActionError(null);
    setNotice(null);
    // In the URL so a reload, a back button or a link to a colleague keeps the
    // teacher. Replaced rather than pushed: picking through five names should
    // not take five presses of Back to leave.
    navigate(userId ? `${OFFICE_PREFIX}/timetable?teacher=${userId}` : `${OFFICE_PREFIX}/timetable`, { replace: true });
  };

  /*
   * `canAdminister` decides what the interface OFFERS; `requireAdmin` in the
   * Worker decides what it PERMITS. This is the first of those, so a teacher
   * who reaches the route is told plainly instead of being shown controls whose
   * every request would come back 403.
   */
  if (!isAdmin) {
    return (
      <div className="stack">
        <h1>School timetable</h1>
        <EmptyState
          title="This is the office's screen"
          body="Entering a colleague's timetable is an administrator's job. Your own week is in the planner, where you can add, move and cancel your periods."
          action={
            <Link to="/planner" className="btn btn-primary">
              Go to your planner
            </Link>
          }
        />
      </div>
    );
  }

  const subjectName = (id: string): string =>
    subjects.find((s) => s.id === id)?.name ?? 'Subject';
  const classOf = (id: string): ClassRow | undefined => classes.find((c) => c.id === id);

  return (
    <div className="stack">
      <div>
        <h1>School timetable</h1>
        <p className="text-muted">
          Enter a teacher&apos;s week for her, so she does not have to import a spreadsheet
          herself. Everything you add here belongs to the teacher you choose, and appears in her
          Today and her planner.
        </p>
      </div>

      <Card title="Whose timetable">
        <SelectField
          label="Teacher"
          value={selected}
          placeholder="Choose a teacher"
          options={assignable.map((m) => ({ value: m.user_id ?? '', label: memberLabel(m) }))}
          onChange={chooseTeacher}
          hint="Their periods, their classes. Nothing is shown until you choose."
        />
        {notYetAssignable.length > 0 ? (
          <p className="text-sm text-muted">
            {notYetAssignable.length} member
            {notYetAssignable.length === 1 ? '' : 's'} cannot be given a timetable yet: an
            invitation has to be accepted before there is an account for a period to belong to,
            and a suspended teacher cannot read her own rows.
          </p>
        ) : null}
      </Card>

      {error ? <Callout tone="danger">{error}</Callout> : null}
      {actionError ? <Callout tone="danger">{actionError}</Callout> : null}
      {notice ? <Callout tone="info">{notice}</Callout> : null}

      {!selected ? (
        <EmptyState
          title="Choose a teacher"
          body="Pick a name above to see the week she teaches, and to build it with her. The office entering the timetable once is the alternative to forty teachers each importing their own."
          action={<span className="text-sm text-muted">Nothing is loaded until you do.</span>}
        />
      ) : loading ? (
        <Card>
          <SkeletonLines count={6} />
        </Card>
      ) : (
        <>
          {/* Says WHOSE week this is, on the screen, at all times. The bug this
              guards against was not a crash: it was a plausible-looking grid
              that belonged to somebody else. */}
          <Card
            title={`${selectedMember ? memberLabel(selectedMember) : 'This teacher'} — every week`}
            action={
              <div className="row-wrap">
                <Button size="sm" variant="ghost" onClick={() => setClassDialog(true)}>
                  Add a class for her
                </Button>
                <Button size="sm" variant="ghost" onClick={() => void load()} loading={busy}>
                  Refresh
                </Button>
              </div>
            }
          >
            {selected === me.user.id ? (
              <Callout tone="info">
                This is your own account, so these are your periods. They behave exactly as they
                do in your planner.
              </Callout>
            ) : null}

            {classes.length === 0 ? (
              <Callout tone="warning">
                This teacher has no classes, and a period needs one. Use &ldquo;Add a class for
                her&rdquo; — the class must be hers, not the office&apos;s, or her planner will
                show a period whose class it cannot resolve.
              </Callout>
            ) : null}

            <p className="text-sm text-muted">
              A subject she invented privately will not be in the subject picker: the subject list
              shows the school&apos;s shared catalogue and your own private subjects only. Pick a
              shared subject, or ask her to add the period herself.
            </p>
          </Card>

          <div className="week-grid">
            {WEEKDAYS.map((weekday) => {
              const dayRows = slots
                .filter((s) => s.weekday === weekday)
                .sort((a, b) => a.start_time.localeCompare(b.start_time));
              return (
                <div key={weekday} className="week-day">
                  <p className="week-day-header">{WEEKDAY_LABELS[weekday]}</p>

                  <div className="stack-sm">
                    {dayRows.length === 0 ? (
                      <p className="text-sm text-muted">No periods</p>
                    ) : null}

                    {dayRows.map((slot) => {
                      /* The response said whose row this is, so it is checked
                         rather than assumed. A mismatch means the list and the
                         chosen teacher have come apart, and an edit from here
                         would be an edit to a stranger's timetable. */
                      const foreign = slot.owner_id !== selected;
                      const row = classOf(slot.class_id);
                      return (
                        <div key={slot.id} className="stack-sm">
                          <div className="period-row" style={{ gridTemplateColumns: '1fr' }}>
                            <span className="period-time">
                              {formatTimeLabel(slot.start_time)}–{formatTimeLabel(slot.end_time)}
                            </span>
                            <span className="period-row-title">{subjectName(slot.subject_id)}</span>
                            <span className="text-sm text-muted">
                              {row ? classLabel(row) : 'A class of hers'}
                              {slot.period_label ? ` · ${slot.period_label}` : ''}
                              {slot.room ? ` · ${slot.room}` : ''}
                            </span>
                            {foreign ? (
                              <Badge tone="danger">Belongs to another teacher</Badge>
                            ) : null}
                          </div>
                          <Button
                            size="sm"
                            variant="ghost"
                            disabled={foreign}
                            onClick={() => {
                              setActionError(null);
                              setEditing(slot);
                            }}
                          >
                            Change this period
                          </Button>
                        </div>
                      );
                    })}

                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => {
                        setActionError(null);
                        setAddFor(weekday);
                      }}
                    >
                      + Add a period
                    </Button>
                  </div>
                </div>
              );
            })}
          </div>
        </>
      )}

      {/* ------------------------------------------------- add a period */}
      {/* Archived classes are shown when EDITING a period that already uses one,
          so the dialog does not look as though it lost her class, but they are
          never offered for a NEW period. */}
      {addFor && selectedMember ? (
        <AddPeriodDialog
          weekday={addFor}
          who={memberLabel(selectedMember)}
          classes={classes.filter((c) => !c.archived)}
          subjects={subjects}
          busy={busy}
          error={actionError}
          onClose={() => {
            setAddFor(null);
            setActionError(null);
          }}
          onSubmit={async (payload) => {
            const ok = await act(() =>
              /*
               * `teacherId` first, and always. `CreateSlotSchema` is `.strict()`,
               * so these keys are exactly its keys and no others; the route's
               * `resolveOwner` then refuses the field from anybody who is not an
               * administrator, and the `app_guard_owned_row_membership` trigger
               * refuses it again at the database.
               */
              api.post('/api/slots', { teacherId: selected, ...payload }),
            );
            if (ok) {
              setAddFor(null);
              setNotice('Added to her week. It is in her Today and her planner now.');
            }
          }}
        />
      ) : null}

      {/* --------------------------------------------- change one period */}
      {editing ? (
        <EditPeriodDialog
          slot={editing}
          who={selectedMember ? memberLabel(selectedMember) : 'this teacher'}
          classes={classes}
          subjects={subjects}
          /* Reassignment targets exclude the current owner: "move to" and
             "leave where it is" are different decisions and should not look
             like the same one. */
          others={assignable.filter((m) => m.user_id !== editing.owner_id)}
          busy={busy}
          error={actionError}
          onClose={() => {
            setEditing(null);
            setActionError(null);
          }}
          onSave={async (patch) => {
            const ok = await act(() => api.patch(`/api/slots/${editing.id}`, patch));
            if (ok) {
              setEditing(null);
              setNotice(
                'teacherId' in patch
                  ? 'Moved to the other teacher. It has left this week and joined theirs.'
                  : 'Saved. Her week is updated from today onwards.',
              );
            }
          }}
          onDelete={async () => {
            const ok = await act(() => api.delete(`/api/slots/${editing.id}`));
            if (ok) {
              setEditing(null);
              setNotice('Removed from every week.');
            }
          }}
        />
      ) : null}

      {/* ----------------------------------------- add a class for her */}
      {classDialog && selectedMember ? (
        <AddClassDialog
          who={memberLabel(selectedMember)}
          subjects={subjects}
          canSeedCatalogue={me.membership.role === 'super_admin'}
          busy={busy}
          error={actionError}
          onClose={() => {
            setClassDialog(false);
            setActionError(null);
          }}
          onSubmit={async (payload) => {
            const ok = await act(() =>
              /*
               * Owned by the TEACHER, not by the office. `classes_select_own` is
               * `owner_id = auth.uid()`, so a class the office kept would be
               * invisible to her: her planner would show a period whose class
               * cannot be resolved, her topic pickers would be empty, and AI
               * generation against that classId would 404 for her.
               */
              api.post('/api/classes', { teacherId: selected, ...payload }),
            );
            if (ok) {
              setClassDialog(false);
              setNotice('The class is hers. You can now give her a period in it.');
            }
          }}
        />
      ) : null}
    </div>
  );
}

/* ========================================================================== */
/* Dialogs                                                                     */
/*                                                                             */
/* Each owns its own draft state and is mounted on open, so Cancel discards a   */
/* half-typed period rather than leaving it to reappear — the same reason the   */
/* planner's dialogs are split out of the screen.                               */
/* ========================================================================== */

/** Exactly the keys of `CreateSlotSchema`, minus the `teacherId` the screen adds. */
interface NewSlot {
  weekday: Weekday;
  startTime: string;
  endTime: string;
  classId: string;
  subjectId: string;
  periodLabel: string;
  room: string | null;
}

function AddPeriodDialog({
  weekday,
  who,
  classes,
  subjects,
  busy,
  error,
  onClose,
  onSubmit,
}: {
  readonly weekday: Weekday;
  readonly who: string;
  readonly classes: readonly ClassRow[];
  readonly subjects: readonly Subject[];
  readonly busy: boolean;
  readonly error: string | null;
  readonly onClose: () => void;
  readonly onSubmit: (payload: NewSlot) => void | Promise<void>;
}): ReactNode {
  const [day, setDay] = useState<string>(weekday);
  const [startTime, setStartTime] = useState('09:30');
  const [endTime, setEndTime] = useState('10:10');
  const [classId, setClassId] = useState('');
  const [periodLabel, setPeriodLabel] = useState('');
  const [room, setRoom] = useState('');

  /*
   * The subject is DERIVED from her class, never picked separately.
   *
   * Two reasons. First, a class belongs to exactly one subject, so a separate
   * picker can only ever be redundant or wrong, and the copy endpoint shows
   * what "wrong" costs: a row whose class and subject disagree. Second, and
   * decisively, `GET /api/subjects` returns the shared catalogue plus the
   * CALLER's own private subjects and takes no teacherId — so the office could
   * never have picked a subject that this teacher privately invented, and
   * could have picked one of its OWN private subjects, which she cannot see at
   * all. Her planner would then show a period whose subject does not resolve.
   *
   * Reading it off the class sidesteps all of that: her class already points
   * at a subject she can see.
   */
  const chosenClass = classes.find((c) => c.id === classId);
  const missingCatalog = classes.length === 0;
  const ready = Boolean(chosenClass) && startTime < endTime;

  return (
    <Dialog title={`Add a period for ${who}`} open onClose={onClose}>
      {error ? <Callout tone="danger">{error}</Callout> : null}

      <Callout tone="info">
        This period repeats every week and belongs to her. Cancelling or moving one single day is
        hers to do, in her own planner.
      </Callout>

      {missingCatalog ? (
        <Callout tone="warning">
          A period needs one of her classes. Add a class for her first.
        </Callout>
      ) : null}

      <SelectField
        label="Day of the week"
        value={day}
        options={WEEKDAYS.map((w) => ({ value: w, label: WEEKDAY_LABELS[w] }))}
        onChange={setDay}
      />
      <SelectField
        label="Her class"
        value={classId}
        placeholder="Choose one of her classes"
        options={classes.map((c) => ({ value: c.id, label: classLabel(c) }))}
        onChange={setClassId}
      />
      {chosenClass ? (
        <p className="text-sm text-muted">
          {/*
            The name may be unknown here even though the id is correct: this is
            the office's view of the catalogue, which does not include a subject
            she invented privately. The period is still created correctly,
            because the id comes from her class.
          */}
          Subject:{' '}
          {subjects.find((s) => s.id === chosenClass.subject_id)?.name ?? 'as set on her class'} —
          taken from her class, so it always matches.
        </p>
      ) : null}
      <div className="row-wrap">
        <TextField label="Starts" type="time" value={startTime} onChange={setStartTime} />
        <TextField
          label="Ends"
          type="time"
          value={endTime}
          onChange={setEndTime}
          error={startTime < endTime ? undefined : 'Must be after the start time.'}
        />
      </div>
      <TextField
        label="Period name (optional)"
        value={periodLabel}
        onChange={setPeriodLabel}
        hint="For example “Period 3”."
      />
      <TextField label="Room (optional)" value={room} onChange={setRoom} />

      <div className="row-wrap">
        <Button
          variant="primary"
          loading={busy}
          disabled={!ready || missingCatalog}
          onClick={() =>
            void onSubmit({
              // The select gives a string; narrowed here because the schema's
              // enum would reject anything else and the day came from WEEKDAYS.
              weekday: day as Weekday,
              startTime,
              endTime,
              classId,
              subjectId: chosenClass?.subject_id ?? '',
              periodLabel,
              room: room.trim() || null,
            })
          }
        >
          Add to her week
        </Button>
        <Button variant="ghost" onClick={onClose}>
          Cancel
        </Button>
      </div>
    </Dialog>
  );
}

function EditPeriodDialog({
  slot,
  who,
  classes,
  subjects,
  others,
  busy,
  error,
  onClose,
  onSave,
  onDelete,
}: {
  readonly slot: Slot;
  readonly who: string;
  readonly classes: readonly ClassRow[];
  readonly subjects: readonly Subject[];
  readonly others: readonly Member[];
  readonly busy: boolean;
  readonly error: string | null;
  readonly onClose: () => void;
  readonly onSave: (patch: Record<string, unknown>) => void | Promise<void>;
  readonly onDelete: () => void | Promise<void>;
}): ReactNode {
  const [weekday, setWeekday] = useState<string>(slot.weekday);
  const [startTime, setStartTime] = useState(slot.start_time);
  const [endTime, setEndTime] = useState(slot.end_time);
  const [classId, setClassId] = useState(slot.class_id);
  /*
   * The subject follows the class here too, for the reasons in
   * AddPeriodDialog. Moving a period to another of her classes therefore moves
   * its subject with it, which is the only coherent outcome: the alternative
   * is a Mathematics period attached to her Science class.
   */
  const chosenClass = classes.find((c) => c.id === classId);
  const subjectId = chosenClass?.subject_id ?? slot.subject_id;
  const [periodLabel, setPeriodLabel] = useState(slot.period_label);
  const [room, setRoom] = useState(slot.room ?? '');
  const [moveTo, setMoveTo] = useState('');
  const [confirmDelete, setConfirmDelete] = useState(false);

  return (
    <Dialog title={`${who} · ${formatTimeLabel(slot.start_time)}`} open onClose={onClose}>
      {error ? <Callout tone="danger">{error}</Callout> : null}

      <Callout tone="info">
        These changes affect every week. A cancellation or a one-day move is hers to make in her
        own planner, where the day is in front of her.
      </Callout>

      <Card title="The weekly period">
        <SelectField
          label="Day of the week"
          value={weekday}
          options={WEEKDAYS.map((w) => ({ value: w, label: WEEKDAY_LABELS[w] }))}
          onChange={setWeekday}
        />
        <div className="row-wrap">
          <TextField label="Starts" type="time" value={startTime} onChange={setStartTime} />
          <TextField
            label="Ends"
            type="time"
            value={endTime}
            onChange={setEndTime}
            error={startTime < endTime ? undefined : 'Must be after the start time.'}
          />
        </div>
        <SelectField
          label="Her class"
          value={classId}
          placeholder="Choose one of her classes"
          options={classes.map((c) => ({ value: c.id, label: classLabel(c) }))}
          onChange={setClassId}
        />
        <p className="text-sm text-muted">
          Subject: {subjects.find((s) => s.id === subjectId)?.name ?? 'as set on her class'} —
          taken from her class.
        </p>
        <TextField label="Period name" value={periodLabel} onChange={setPeriodLabel} />
        <TextField label="Room" value={room} onChange={setRoom} />

        <Button
          variant="primary"
          loading={busy}
          disabled={startTime >= endTime}
          onClick={() => {
            /* Only what changed is sent. Posting the whole row back would let
               this form overwrite an edit made elsewhere — on her own planner,
               most likely — with values it merely displayed. `teacherId` is
               never in this patch: reassignment is the separate, named action
               below. */
            const patch: Record<string, unknown> = {};
            if (weekday !== slot.weekday) patch.weekday = weekday;
            if (startTime !== slot.start_time) patch.startTime = startTime;
            if (endTime !== slot.end_time) patch.endTime = endTime;
            if (classId !== slot.class_id) patch.classId = classId;
            if (subjectId !== slot.subject_id) patch.subjectId = subjectId;
            if (periodLabel !== slot.period_label) patch.periodLabel = periodLabel;
            if (room !== (slot.room ?? '')) patch.room = room.trim() || null;
            if (Object.keys(patch).length === 0) {
              onClose();
              return;
            }
            void onSave(patch);
          }}
        >
          Save the weekly period
        </Button>
      </Card>

      {others.length > 0 ? (
        <Card title="Give this period to another teacher">
          <Callout tone="warning">
            The period leaves this teacher&apos;s week entirely and joins theirs. Lessons already
            written against it stay with whoever wrote them, and the class must be one the new
            teacher owns or her planner will not be able to resolve it.
          </Callout>
          <SelectField
            label="New teacher"
            value={moveTo}
            placeholder="Choose a teacher"
            options={others.map((m) => ({ value: m.user_id ?? '', label: memberLabel(m) }))}
            onChange={setMoveTo}
          />
          <Button
            loading={busy}
            disabled={!moveTo}
            /* The only write in this screen that sends `teacherId` for somebody
               other than the teacher on screen, which is why it is its own
               button with its own confirmation text. */
            onClick={() => void onSave({ teacherId: moveTo })}
          >
            Move the period
          </Button>
        </Card>
      ) : null}

      <Card title="Remove it">
        {confirmDelete ? (
          <>
            <Callout tone="danger">
              This removes the period from every week, including dates already past. Lessons she
              has written are not deleted, but they will no longer be attached to a period.
            </Callout>
            <div className="row-wrap">
              <Button variant="danger" loading={busy} onClick={() => void onDelete()}>
                Yes, delete it
              </Button>
              <Button variant="ghost" onClick={() => setConfirmDelete(false)}>
                Keep it
              </Button>
            </div>
          </>
        ) : (
          <Button variant="ghost" onClick={() => setConfirmDelete(true)}>
            Delete this period from every week
          </Button>
        )}
      </Card>
    </Dialog>
  );
}

/** Exactly the keys of `CreateClassSchema`, minus the `teacherId` the screen adds. */
interface NewClass {
  name: string;
  grade: string;
  section: string;
  subjectId: string;
}

function AddClassDialog({
  who,
  subjects,
  canSeedCatalogue,
  busy,
  error,
  onClose,
  onSubmit,
}: {
  readonly who: string;
  readonly subjects: readonly Subject[];
  /** Whether THIS reader may create a shared subject. Only the Owner may. */
  readonly canSeedCatalogue: boolean;
  readonly busy: boolean;
  readonly error: string | null;
  readonly onClose: () => void;
  readonly onSubmit: (payload: NewClass) => void | Promise<void>;
}): ReactNode {
  const [grade, setGrade] = useState('');
  const [section, setSection] = useState('');
  const [subjectId, setSubjectId] = useState('');

  // Classes 1 to 10, which is the whole school this is built for.
  const grades = Array.from({ length: 10 }, (_, i) => String(i + 1));
  const shareable = subjects.filter((s) => s.visibility === 'shared');
  const ready = Boolean(grade) && Boolean(subjectId);

  return (
    <Dialog title={`Add a class for ${who}`} open onClose={onClose}>
      {error ? <Callout tone="danger">{error}</Callout> : null}

      <Callout tone="info">
        The class will belong to her, not to the office. That is what makes it visible in her
        planner and usable for her lessons.
      </Callout>

      <SelectField
        label="Class"
        value={grade}
        placeholder="Choose a class"
        options={grades.map((g) => ({ value: g, label: `Class ${g}` }))}
        onChange={setGrade}
      />
      <TextField
        label="Section (optional)"
        value={section}
        onChange={setSection}
        hint="For example “A”. Leave it empty if the class has no sections."
      />
      {/*
        ONLY the shared catalogue.
        `GET /api/subjects` also returns the CALLER's own private subjects, and
        a private subject of the office is invisible to the teacher
        (`subjects_select` is `visibility = 'shared' or owner_id = auth.uid()`).
        Creating her class on one would give her a class whose subject does not
        resolve: an empty topic picker, a planner row that cannot be read, and
        AI generation that 404s for her. That is the same defect that five HIGH
        findings in this feature all shared, so the filter is here rather than
        in a comment asking the next person to remember.
      */}
      <SelectField
        label="Subject she teaches it"
        value={subjectId}
        placeholder="Choose a subject"
        options={shareable.map((s) => ({ value: s.id, label: s.name }))}
        onChange={setSubjectId}
      />
      {shareable.length === 0 ? (
        /*
         * The instruction has to match who is reading it.
         *
         * This said "Add one in Classes & subjects first" to everybody. Only the
         * OWNER may create a shared subject -- `POST /api/subjects` refuses
         * anyone else and RLS refuses them too, deliberately: seeding the
         * school's catalogue is not an office errand. So for an Administrator
         * this was an instruction they could not follow, pointing at a screen
         * whose shared-subject control is not offered to them. Telling them who
         * CAN do it is the useful sentence; telling them to do it themselves is
         * the "control that cannot work" defect in the form of copy.
         */
        <Callout tone="warning">
          The school catalogue is empty, so there is no subject every teacher can see.{' '}
          {canSeedCatalogue
            ? 'Add one in Classes & subjects first.'
            : 'Only the owner of the school can add one — ask them to, and this will work.'}
        </Callout>
      ) : null}

      <div className="row-wrap">
        <Button
          variant="primary"
          loading={busy}
          disabled={!ready}
          onClick={() =>
            void onSubmit({
              // `name` is required by the schema and is what a school would say
              // out loud, so it is composed rather than asked for twice.
              name: section.trim() ? `Class ${grade} ${section.trim()}` : `Class ${grade}`,
              grade,
              section: section.trim(),
              subjectId,
            })
          }
        >
          Add the class
        </Button>
        <Button variant="ghost" onClick={onClose}>
          Cancel
        </Button>
      </div>
    </Dialog>
  );
}
