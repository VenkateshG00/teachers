/**
 * Cover for an absent teacher: whose periods are they, and is anything ready?
 *
 * WHY THIS SCREEN EXISTS. When a teacher telephones in sick at 8am the office
 * has to put somebody in front of her classes. Every fact needed for that
 * already exists — the timetable (`GET /api/schedule?teacherId=`), the school
 * calendar, the cancellations, and whatever she has prepared — and nothing put
 * the three together, so the office's only route to it was to ring the absent
 * teacher and ask her for her own timetable.
 *
 * WHAT IT HONESTLY CANNOT DO, and why there is no "open the lesson" button on
 * every row. A teacher's lessons are owner-scoped in the database and stay that
 * way on purpose. `lessons` has `lessons_select_own` only
 * (supabase/migrations/0006_rls.sql:139-171 generates it for the `owned`
 * array); 0009 deleted `lessons_select_shared`
 * (0009_shared_content_sanitised.sql:29) because it exposed `body`, which holds
 * the assessment guidance and the teacher notes; and 0019 — the migration that
 * did widen the timetable to the office — says in its own text that this line
 * is deliberate: "Note this is a timetable, not teacher CONTENT: it says Priya
 * teaches 6A maths at 09:30, not what she plans to say. Lessons, quizzes and
 * results stay owner-scoped" (0019_school_timetable.sql:37-39). Nothing after
 * 0019 widens it: 0022 widened SUBJECTS for a Super Admin and says explicitly
 * that it "says nothing about lessons".
 *
 * Three consequences shape this screen, and each one is a defect avoided rather
 * than a feature skipped:
 *
 *  1. `period.plan` IS ALWAYS NULL FOR A COLLEAGUE. `loadTeachingDays` reads
 *     the lessons that fill `plan` through the caller's own token with
 *     `owner_id = <the chosen teacher>` (worker/routes/schedule.ts:159-163),
 *     and RLS returns nothing for that filter. So a readiness flag built from
 *     `plan` would have read "nothing prepared" for every period of every
 *     colleague — a confident lie that would send a substitute in empty-handed
 *     while the lesson sat finished in the database. Readiness here comes from
 *     `GET /api/admin/view-as/:id` instead, which is the one sanctioned door:
 *     allowlisted tables, read-only, and audited (worker/supabase.ts:277 and
 *     worker/routes/admin.ts:343).
 *
 *  2. THE LESSON CAN ONLY BE OPENED IF SHE PUBLISHED IT. Class Mode fetches
 *     `GET /api/lessons/:id/presentation`; for a non-owner the row read returns
 *     nothing and the handler falls back to `app_shared_lesson`
 *     (worker/routes/lessons.ts:174-182), which joins `resources` to
 *     `resource_shares` — so it answers only for a lesson published into the
 *     school library and shared. "Open for the substitute" is therefore
 *     rendered ONLY for those lessons, checked against the shared library
 *     listing before the button exists. A button on every row would have been
 *     the repeat of this codebase's most common defect: a control whose server
 *     refuses it.
 *
 *  3. AN EXTRA PERIOD IS INVISIBLE HERE. `extra_periods` got no admin select
 *     policy in 0019, so a one-off cover period she added herself does not come
 *     back in this response at all. The screen says so rather than implying the
 *     day is complete.
 *
 * None of this is worked around. No server change is invented; the view-as
 * route and the library are used exactly as they already are, and every row
 * states which of the three it is in.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { api, ApiClientError } from '../lib/api.js';
import { useMe } from '../lib/app-state.js';
import { OFFICE_PREFIX } from '../lib/door.js';
import { Link, useNavigate, useRoute } from '../lib/router.js';
import {
  Badge, Button, Callout, Card, EmptyState, SelectField, SkeletonLines, TextField,
} from '../components/ui.js';
import { ROLE_LABELS, canAdminister } from '../../shared/constants.js';
import type { Role } from '../../shared/constants.js';
import type { ResolvedPeriod, TeachingDay } from '../../shared/day.js';
import { formatDateLabel, formatTimeLabel, isIsoDate, todayInZone } from '../../shared/time.js';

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
  visibility: 'shared' | 'private';
}

/**
 * One row of the view-as lesson roster.
 *
 * Every field is in that route's own select list —
 * `id,title,status,period_date,subject_id,class_id,updated_at`
 * (worker/routes/admin.ts:393-398). `period_key` is NOT in it, which is why the
 * match below is by date, class and subject rather than by the period key the
 * schedule already carries. Asking for a column that is not selected would be
 * PostgREST 42703, which this codebase has already shipped twice.
 */
interface CoverLesson {
  id: string;
  title: string;
  status: string;
  period_date: string | null;
  subject_id: string | null;
  class_id: string | null;
  updated_at: string;
}

/** Only the part of the view-as payload this screen reads. */
interface ViewAsPayload {
  teacher: { userId: string; displayName: string; role: Role };
  lessons: CoverLesson[];
}

/** A library row as `GET /api/resources` returns it, plus the two computed flags. */
interface ResourceRow {
  id: string;
  kind: string;
  title: string;
  lesson_id: string | null;
  owner_id: string;
  shared: boolean;
  mine: boolean;
}

/**
 * The cap on the view-as roster, repeated here because it decides what the
 * screen may claim. The route asks for the 25 most recently updated lessons
 * (worker/routes/admin.ts:399), so a full 25 means there may be more it did not
 * send — and "nothing prepared" stops being a safe thing to say.
 */
const COVER_LESSON_LIMIT = 25;

/**
 * What a member is called in a picker.
 *
 * `display_name` first: `app_claim_invitation` (0008) NULLS `invited_email` on
 * acceptance and `memberships` carries no name, so every ACTIVE member — the
 * only people who can be absent — would otherwise read as unnamed. The email
 * stays as the fallback for somebody who has not accepted yet, who genuinely
 * has a name nowhere.
 */
function memberLabel(member: Member): string {
  const who = member.display_name ?? member.invited_email ?? 'an account with no name yet';
  return `${who} · ${ROLE_LABELS[member.role]}`;
}

function classLabel(row: ClassRow): string {
  return `${row.section ? `Class ${row.grade} ${row.section}` : `Class ${row.grade}`}${
    row.archived ? ' — archived' : ''
  }`;
}

/** How a period's material stands, from the office's side of the RLS boundary. */
type Readiness =
  | { kind: 'none' }
  | { kind: 'unknown'; reason: string }
  | { kind: 'draft'; lesson: CoverLesson }
  | { kind: 'archived'; lesson: CoverLesson }
  | { kind: 'sealed'; lesson: CoverLesson }
  | { kind: 'openable'; lesson: CoverLesson };

export function SubstituteScreen(): ReactNode {
  const me = useMe();
  const route = useRoute();
  const navigate = useNavigate();
  const isAdmin = canAdminister(me.membership.role);

  /*
   * The school's own timezone, not the browser's. A phone left on another
   * timezone would otherwise offer yesterday as "today" and the office would
   * cover the wrong day's periods. `me.workspace` is null only before
   * onboarding, which cannot reach this route.
   */
  const timeZone = me.workspace?.timezone ?? 'Asia/Kolkata';

  const [members, setMembers] = useState<Member[]>([]);
  /**
   * Who is absent. The empty string means nobody is chosen yet, and NOT "me":
   * defaulting to the caller would open a screen about a colleague's work
   * already pointed at somebody.
   */
  const [selected, setSelected] = useState(() => route.search.get('teacher') ?? '');
  const [date, setDate] = useState(() => {
    const fromUrl = route.search.get('date');
    return fromUrl && isIsoDate(fromUrl) ? fromUrl : todayInZone(timeZone);
  });

  const [day, setDay] = useState<TeachingDay | null>(null);
  const [classes, setClasses] = useState<ClassRow[]>([]);
  const [subjects, setSubjects] = useState<Subject[]>([]);
  const [cover, setCover] = useState<ViewAsPayload | null>(null);
  /** Why the readiness column is blank, when it is. Not fatal to the period list. */
  const [coverError, setCoverError] = useState<string | null>(null);
  const [sharedLessonIds, setSharedLessonIds] = useState<ReadonlySet<string>>(new Set());
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [cancelling, setCancelling] = useState<string | null>(null);

  /* Only an active member with an account. An invited member has no `user_id`,
     so there is nothing for a period or a lesson to belong to; `view-as`
     refuses a member who is not active (worker/routes/admin.ts:365). Both are
     counted below as text instead, so the office is told why a colleague is
     missing rather than left looking for the name. */
  const coverable = useMemo(
    () => members.filter((m) => m.status === 'active' && m.user_id !== null),
    [members],
  );
  const notCoverable = useMemo(
    () => members.filter((m) => m.status !== 'active' || m.user_id === null),
    [members],
  );
  const selectedMember = useMemo(
    () => coverable.find((m) => m.user_id === selected) ?? null,
    [coverable, selected],
  );
  const isOwnAccount = selected !== '' && selected === me.user.id;

  /*
   * A `?teacher=` id that is not actually coverable is cleared, with a reason.
   *
   * `selected` comes from the URL, so a bookmarked link can name somebody since
   * suspended, only ever invited, or from another workspace. Left in place the
   * period list would load empty and the readiness column would read "nothing
   * prepared", which is indistinguishable from a teacher with a free day.
   */
  useEffect(() => {
    if (!selected || members.length === 0) return;
    if (coverable.some((m) => m.user_id === selected)) return;
    const known = members.find((m) => m.user_id === selected);
    setSelected('');
    setError(
      known
        ? `${memberLabel(known)} cannot be covered from here: ${
            known.status === 'suspended'
              ? 'the account is suspended, so neither the timetable nor the lessons can be read.'
              : 'the invitation has not been accepted yet, so there is no timetable.'
          } Choose somebody else.`
        : 'That link names somebody who is not on the staff list. Choose a teacher.',
    );
  }, [selected, members, coverable]);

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

  const requestRef = useRef(0);

  /**
   * Cancelling one of the absent teacher's periods for this date.
   *
   * WHY THE OFFICE NEEDED THIS, and why its absence was a defect rather than a
   * missing feature. `POST /api/exceptions` says so in its own comment --
   * "an administrator may cancel a teacher's period, and the exception must
   * then be owned by that teacher or nobody will ever see it" -- and it resolves
   * the owner from the SLOT for exactly that reason. The server was written for
   * this caller. The only interface for it was the teacher's Planner, which an
   * administrator is redirected out of because they do not teach. So the office
   * could see that a period needed covering and could not record that it would
   * not happen; they had to telephone the teacher who was off sick and ask her
   * to cancel her own lesson.
   *
   * Cancel only, not move or replace. Moving a period is timetable planning and
   * belongs on the timetable screen with the whole week in view; what the office
   * needs at 8:50am, when nobody can take class 7, is to stop the period
   * appearing in anybody's Today.
   */
  const cancelPeriod = async (period: { key: string; slotId: string | null }): Promise<void> => {
    if (!period.slotId) return;
    setCancelling(period.key);
    setError(null);
    try {
      await api.post('/api/exceptions', {
        slotId: period.slotId,
        originalDate: date,
        kind: 'cancelled',
        note: 'Cancelled by the school office',
      });
      await load();
    } catch (caught) {
      /*
       * A repeated submission is a 409 by the unique constraint on
       * (slot_id, original_date), which is the honest answer rather than a
       * second exception stacked on the first.
       */
      setError(
        caught instanceof Error
          ? caught.message
          : 'Could not cancel that period. It may already have been changed.',
      );
    } finally {
      setCancelling(null);
    }
  };

  const load = useCallback(async (): Promise<void> => {
    if (!selected || !isIsoDate(date)) {
      setDay(null);
      setCover(null);
      setCoverError(null);
      return;
    }

    /*
     * Newest request wins. Switching teachers or nudging the date twice quickly
     * could otherwise leave teacher A's periods on screen under B's name, with
     * B's readiness column beside them — the worst possible mixture, because
     * each half is individually plausible.
     */
    const ticket = (requestRef.current += 1);
    setLoading(true);
    setError(null);
    setCoverError(null);

    /*
     * `teacherId` on every scoped request, including when the administrator has
     * chosen their own account: `resolveOwner` collapses that to the caller
     * anyway (worker/routes/schedule.ts:262), and a conditional parameter is a
     * branch that gets forgotten. The classes are hers too, because a period
     * names a class SHE owns.
     *
     * Subjects are not teacher-scoped and cannot be: `GET /api/subjects` has no
     * `teacherId`, so it returns the shared catalogue plus the CALLER's own
     * private subjects. A subject she invented privately shows as "Subject"
     * below, and the callout says why.
     */
    const who = encodeURIComponent(selected);
    const when = encodeURIComponent(date);

    try {
      const [scheduleResponse, classResponse, subjectResponse] = await Promise.all([
        api.get<{ days: TeachingDay[]; timezone: string }>(
          `/api/schedule?from=${when}&to=${when}&teacherId=${who}`,
        ),
        // `limit` must be at most LIMITS.pageSize (100); asking for more is a 400.
        api.get<{ classes: ClassRow[] }>(`/api/classes?teacherId=${who}&limit=100`),
        api.get<{ subjects: Subject[] }>('/api/subjects?limit=100'),
      ]);
      if (ticket !== requestRef.current) return;
      setDay(scheduleResponse.days[0] ?? null);
      // Archived classes are kept: a period on one must still name its class,
      // and `classLabel` marks it rather than hiding it.
      setClasses(classResponse.classes);
      setSubjects(subjectResponse.subjects);
    } catch (caught) {
      if (ticket !== requestRef.current) return;
      setDay(null);
      setError(caught instanceof Error ? caught.message : 'Could not load that day.');
      setLoading(false);
      return;
    }

    /*
     * The readiness half, in its own try: a refusal here must not take the
     * period list down with it. Knowing which classes need covering is useful
     * on its own, and it is the half that always works.
     */
    try {
      /*
       * Reading your own account through view-as is refused by name — "that is
       * your own account" (worker/routes/admin.ts:378-381) — so it is not
       * asked. Your own lessons are not the problem this screen solves: they
       * arrive in `period.plan` already, because RLS returns them to you.
       */
      const [coverResponse, resourceResponse] = await Promise.all([
        isOwnAccount
          ? Promise.resolve(null)
          : api.get<ViewAsPayload>(`/api/admin/view-as/${who}`),
        /*
         * The library, which decides whether a lesson can be OPENED. `scope`
         * is 'shared' rather than 'mine', and no owner filter is applied by
         * the route for it, so RLS returns the caller's own rows plus every
         * resource with a share — exactly the set `app_shared_lesson` will
         * answer for. `limit` is capped at 100 by LIMITS.pageSize.
         */
        api.get<{ resources: ResourceRow[] }>('/api/resources?scope=shared&limit=100'),
      ]);
      if (ticket !== requestRef.current) return;
      setCover(coverResponse);
      setSharedLessonIds(
        new Set(
          resourceResponse.resources
            .map((r) => (r.shared ? r.lesson_id : null))
            .filter((id): id is string => id !== null),
        ),
      );
    } catch (caught) {
      if (ticket !== requestRef.current) return;
      setCover(null);
      /*
       * Named reasons, because each one has a different answer for the office.
       * `view-as` refuses an administrator or the owner as a target unless the
       * caller is the Super Admin (worker/routes/admin.ts:374) — a colleague of
       * equal rank cannot have their work read without their knowing.
       */
      setCoverError(
        caught instanceof ApiClientError && caught.code === 'forbidden'
          ? 'Only the Owner may look at an administrator’s prepared lessons, so this column is blank. The periods below are still correct.'
          : caught instanceof Error
            ? `The prepared lessons could not be read: ${caught.message} The periods below are still correct.`
            : 'The prepared lessons could not be read. The periods below are still correct.',
      );
    } finally {
      if (ticket === requestRef.current) setLoading(false);
    }
  }, [selected, date, isOwnAccount]);

  useEffect(() => {
    void load();
  }, [load]);

  /** Both choices go in the URL, so the office can send "cover Priya on Thursday". */
  const chooseTeacher = (userId: string): void => {
    setSelected(userId);
    navigate(
      userId
        ? `${OFFICE_PREFIX}/substitute?teacher=${encodeURIComponent(userId)}&date=${encodeURIComponent(date)}`
        : `${OFFICE_PREFIX}/substitute`,
      // Replaced rather than pushed: picking through five names should not take
      // five presses of Back to leave the screen.
      { replace: true },
    );
  };

  const chooseDate = (next: string): void => {
    setDate(next);
    if (selected && isIsoDate(next)) {
      navigate(
        `${OFFICE_PREFIX}/substitute?teacher=${encodeURIComponent(selected)}&date=${encodeURIComponent(next)}`,
        { replace: true },
      );
    }
  };

  /*
   * `canAdminister` decides what the interface OFFERS; `requireAdmin` in the
   * Worker decides what it PERMITS. This is the first of those, so a teacher who
   * reaches the route reads a sentence instead of pressing controls whose every
   * request comes back 403.
   */
  if (!isAdmin) {
    return (
      <div className="stack">
        <h1>Substitution for an absent teacher</h1>
        <EmptyState
          title="This is the office's screen"
          body="Arranging cover is an administrator's job. Your own periods, and the lessons attached to them, are in your planner."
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

  /**
   * What is prepared for one period.
   *
   * The match is by date, class and subject, because the only lesson list the
   * office may read carries no `period_key`. That is a looser join than the
   * schedule's own, so it is stated as such on screen: two lessons for the same
   * class and subject on one day are both reported rather than one being
   * silently chosen.
   */
  const readinessFor = (period: ResolvedPeriod): { state: Readiness; others: number } => {
    /*
     * Your own account is the one case where the schedule already knows. `plan`
     * is filled from `lessons` under your own token, so for yourself it is
     * authoritative and for a colleague it is always null — which is the whole
     * reason the view-as roster is consulted at all.
     */
    if (isOwnAccount) {
      const plan = period.plan;
      if (!plan) return { state: { kind: 'none' }, others: 0 };
      const asLesson: CoverLesson = {
        id: plan.lessonId,
        title: plan.lessonTitle,
        status: plan.status,
        period_date: period.date,
        subject_id: period.subjectId,
        class_id: period.classId,
        updated_at: '',
      };
      if (plan.status === 'draft') return { state: { kind: 'draft', lesson: asLesson }, others: 0 };
      if (plan.status === 'archived') {
        return { state: { kind: 'archived', lesson: asLesson }, others: 0 };
      }
      // Your own approved lesson opens in Class Mode through the ordinary owner
      // path, with no library involved.
      return { state: { kind: 'openable', lesson: asLesson }, others: 0 };
    }

    /*
     * The response said whose lessons these are, so it is checked rather than
     * assumed. A mismatch means the roster and the chosen teacher have come
     * apart — the exact shape of the five high-severity bugs that came out of
     * 0019 — and a readiness flag from the wrong person is worse than none.
     */
    if (cover && cover.teacher.userId !== selected) {
      return {
        state: {
          kind: 'unknown',
          reason:
            'The prepared lessons that came back belong to a different account, so they are not shown. Reload the page.',
        },
        others: 0,
      };
    }

    if (!cover) {
      return {
        state: {
          kind: 'unknown',
          reason: coverError ?? 'The prepared lessons have not been read.',
        },
        others: 0,
      };
    }

    const matches = cover.lessons.filter(
      (l) =>
        l.period_date === period.date &&
        l.class_id === period.classId &&
        l.subject_id === period.subjectId,
    );
    const lesson = matches[0];
    if (!lesson) return { state: { kind: 'none' }, others: 0 };
    const others = matches.length - 1;

    if (lesson.status === 'draft') return { state: { kind: 'draft', lesson }, others };
    if (lesson.status === 'archived') return { state: { kind: 'archived', lesson }, others };

    /*
     * Approved, so it may be taught — but only if it is in the school library.
     * `GET /api/lessons/:id/presentation` reads the row under the caller's own
     * token first, gets nothing for a colleague's lesson, and then tries
     * `app_shared_lesson`, which answers only for a published-and-shared
     * lesson. Rendering the button without this check is a 404 in the hands of
     * a substitute two minutes before the bell.
     */
    return {
      state: sharedLessonIds.has(lesson.id)
        ? { kind: 'openable', lesson }
        : { kind: 'sealed', lesson },
      others,
    };
  };

  const periods = day?.periods ?? [];
  const cancelled = day?.cancelled ?? [];
  const rosterIsCapped = (cover?.lessons.length ?? 0) >= COVER_LESSON_LIMIT;

  return (
    <div className="stack">
      <div>
        <h1>Substitution for an absent teacher</h1>
        <p className="text-muted">
          Pick the teacher who is away and the day she is away. This is her timetable for that
          day, with what she has prepared for each period where the office is allowed to see it.
        </p>
      </div>

      <Card title="Who is away, and when">
        <SelectField
          label="Teacher"
          value={selected}
          placeholder="Choose a teacher"
          options={coverable.map((m) => ({ value: m.user_id ?? '', label: memberLabel(m) }))}
          onChange={chooseTeacher}
          hint="Her periods, her classes. Nothing is shown until you choose."
        />
        <TextField
          label="Day to cover"
          type="date"
          value={date}
          onChange={chooseDate}
          error={isIsoDate(date) ? undefined : 'Pick a day as YYYY-MM-DD.'}
          hint={`Today in ${timeZone} is ${todayInZone(timeZone)}.`}
        />
        {notCoverable.length > 0 ? (
          <p className="text-sm text-muted">
            {notCoverable.length} member
            {notCoverable.length === 1 ? '' : 's'} cannot be covered from here: an invitation has
            to be accepted before there is a timetable to read, and a suspended account cannot be
            read at all.
          </p>
        ) : null}
      </Card>

      {error ? <Callout tone="danger">{error}</Callout> : null}

      {!selected ? (
        <EmptyState
          title="Choose a teacher"
          body="Pick a name above to see the periods that need covering on the day you choose, and whether there is a lesson the substitute can teach from."
          action={<span className="text-sm text-muted">Nothing is loaded until you do.</span>}
        />
      ) : loading ? (
        <Card>
          <SkeletonLines count={6} />
        </Card>
      ) : (
        <>
          {/* Says WHOSE day this is, on the screen, at all times. The bug this
              guards against is not a crash: it is a plausible-looking list of
              periods that belongs to a different teacher. */}
          <Card
            title={`${selectedMember ? memberLabel(selectedMember) : 'This teacher'} — ${formatDateLabel(date, timeZone)}`}
            action={
              <Button size="sm" variant="ghost" onClick={() => void load()}>
                Refresh
              </Button>
            }
          >
            {isOwnAccount ? (
              <Callout tone="info">
                This is your own account, so these are your periods and your own lessons — the
                same ones your planner shows. Choose a colleague to arrange cover for her.
              </Callout>
            ) : null}

            {coverError ? <Callout tone="warning">{coverError}</Callout> : null}

            {/* The readiness column names its own source, from the server's
                answer rather than from the picker: two names that disagree is
                the one failure a reader of this screen could not otherwise
                detect. Reading a colleague's prepared work is legitimate and
                is nonetheless written to the audit log, because the person
                being read cannot see it happening — so the office is told. */}
            {cover ? (
              <p className="text-sm text-muted">
                Prepared lessons read for{' '}
                <strong>{cover.teacher.displayName || 'this account'}</strong>, read-only, and
                recorded in the audit log.
              </p>
            ) : null}

            {day?.calendarDay ? (
              <Callout tone="info">
                {day.calendarDay.label} — marked as{' '}
                {day.calendarDay.kind === 'holiday'
                  ? 'a holiday'
                  : day.calendarDay.kind === 'non_teaching'
                    ? 'a non-teaching day'
                    : 'an event'}
                {day.isTeachingDay
                  ? '. Periods still run.'
                  : '. No periods run, so there is nothing to cover.'}
              </Callout>
            ) : null}

            {/* The three limits, said once, where somebody reading a blank
                readiness column will look. Each is a database rule, not a
                missing feature, and each has a different answer. */}
            <p className="text-sm text-muted">
              A teacher&rsquo;s lessons stay private to her: the office can see that a lesson
              exists and whether she has approved it, through the read-only, audited
              &ldquo;view as&rdquo; path, but can open it only if she has published it to the
              school library. A period marked &ldquo;prepared&rdquo; with no button is exactly
              that case &mdash; ask her, or whoever is covering, to work from the syllabus
              instead. A one-off period she added herself for a single day is not visible to the
              office at all, so this list shows her weekly timetable and any changes to it, not
              extra periods.
            </p>

            {rosterIsCapped ? (
              <Callout tone="warning">
                Only her {COVER_LESSON_LIMIT} most recently edited lessons can be read from here,
                and she has at least that many. A period showing nothing prepared may have an
                older lesson behind it, so check with her before telling a substitute there is
                nothing.
              </Callout>
            ) : null}

            {subjects.length > 0 ? (
              <p className="text-sm text-muted">
                A subject she invented privately reads as &ldquo;Subject&rdquo; below: the subject
                list carries the school&rsquo;s shared catalogue and your own private subjects
                only.
              </p>
            ) : null}
          </Card>

          {periods.length === 0 ? (
            <EmptyState
              title={
                day?.isTeachingDay === false
                  ? 'Nothing runs on this day'
                  : 'No periods on this day'
              }
              body={
                day?.isTeachingDay === false
                  ? 'The school calendar marks this day as non-teaching, so there is nothing to cover. Try the next working day.'
                  : 'Her weekly timetable produces no periods for this day. If you expected some, her week may not be entered yet.'
              }
              action={
                <Link
                  to={`${OFFICE_PREFIX}/timetable?teacher=${encodeURIComponent(selected)}`}
                  className="btn btn-secondary"
                >
                  Check her timetable
                </Link>
              }
            />
          ) : (
            <Card title={`${periods.length} period${periods.length === 1 ? '' : 's'} to cover`}>
              <div className="period-list">
                {periods.map((period) => {
                  const { state, others } = readinessFor(period);
                  const row = classOf(period.classId);
                  return (
                    <div key={period.key} className="stack-sm">
                      <div className="period-row" style={{ gridTemplateColumns: '1fr' }}>
                        <span className="period-time">
                          {formatTimeLabel(period.startTime)}&ndash;
                          {formatTimeLabel(period.endTime)}
                        </span>
                        <span className="period-row-title">
                          {row ? classLabel(row) : 'A class of hers'} ·{' '}
                          {subjectName(period.subjectId)}
                        </span>
                        <span className="text-sm text-muted">
                          {period.periodLabel ? `${period.periodLabel}` : 'Period'}
                          {period.room ? ` · ${period.room}` : ''}
                          {period.source === 'extra' ? ' · one-off period' : ''}
                        </span>

                        {period.changed ? (
                          <span className="text-sm text-muted">
                            Changed:{' '}
                            {period.changed.kind === 'moved'
                              ? `moved here from ${period.changed.originalDate}`
                              : period.changed.kind === 'replaced'
                                ? 'the subject was replaced'
                                : 'cancelled'}
                            {period.changed.note ? ` — ${period.changed.note}` : ''}
                          </span>
                        ) : null}

                        <ReadinessLine state={state} others={others} />

                        {/*
                         * Offered only when there is a slot to attach the
                         * exception to, and only when the period has not already
                         * been changed -- a cancelled period showing a Cancel
                         * button is the "control that cannot work" this codebase
                         * keeps having to remove.
                         */}
                        {period.slotId && !period.changed ? (
                          <Button
                            size="sm"
                            variant="ghost"
                            loading={cancelling === period.key}
                            onClick={() => void cancelPeriod(period)}
                          >
                            Cancel this period
                          </Button>
                        ) : null}
                      </div>
                    </div>
                  );
                })}
              </div>
            </Card>
          )}

          {cancelled.length > 0 ? (
            /* Shown so the office does not arrange cover for a period that is
               not happening. A cancellation entered by the teacher is visible
               here because `period_exceptions` DID get an admin select policy
               in 0019; the lessons behind them did not. */
            <Card title="Not happening on this day">
              <div className="period-list">
                {cancelled.map((period) => {
                  const row = classOf(period.classId);
                  return (
                    <div key={period.key} className="period-row period-row-cancelled">
                      <span className="period-time">
                        {formatTimeLabel(period.startTime)}&ndash;
                        {formatTimeLabel(period.endTime)}
                      </span>
                      <span className="period-row-title">
                        {row ? classLabel(row) : 'A class of hers'} ·{' '}
                        {subjectName(period.subjectId)}
                      </span>
                      <span className="text-sm text-muted">
                        {period.changed?.kind === 'moved'
                          ? 'Moved to another day'
                          : 'Cancelled'}
                        {period.changed?.note ? ` — ${period.changed.note}` : ''}
                      </span>
                    </div>
                  );
                })}
              </div>
            </Card>
          ) : null}
        </>
      )}
    </div>
  );
}

/**
 * The readiness half of one period row.
 *
 * Separated out because it is where this screen is most likely to be made
 * dishonest later: each branch names one database fact, and only ONE of the six
 * is allowed to render a control.
 */
function ReadinessLine({
  state,
  others,
}: {
  state: Readiness;
  others: number;
}): ReactNode {
  const extra =
    others > 0 ? (
      <span className="text-sm text-muted">
        {others} other lesson{others === 1 ? '' : 's'} match this class and subject on this day.
        The match is by class, subject and date, because the office cannot read which period a
        lesson is attached to.
      </span>
    ) : null;

  switch (state.kind) {
    case 'unknown':
      return (
        <>
          <Badge tone="neutral">Not known</Badge>
          <span className="text-sm text-muted">{state.reason}</span>
        </>
      );

    case 'none':
      return (
        <>
          <Badge tone="warning">Nothing prepared</Badge>
          <span className="text-sm text-muted">
            No approved or draft lesson for this class, subject and day that the office can see.
            The substitute will need the syllabus.
          </span>
        </>
      );

    case 'draft':
      return (
        <>
          <Badge tone="warning">Draft only</Badge>
          <span className="text-sm text-muted">
            &ldquo;{state.lesson.title}&rdquo; is still a draft, and nothing unapproved may be
            taught: the server refuses to open it. Only she can approve it.
          </span>
          {extra}
        </>
      );

    case 'archived':
      return (
        <>
          <Badge tone="neutral">Archived</Badge>
          <span className="text-sm text-muted">
            &ldquo;{state.lesson.title}&rdquo; has been archived — it was taught and is no longer
            the current material, so it cannot be opened.
          </span>
          {extra}
        </>
      );

    case 'sealed':
      /*
       * The honest dead end, and the reason this screen has no button on every
       * row. The lesson is approved and ready; it simply is not readable by
       * anybody but its owner, because it has not been published to the
       * library. Saying so beats a button that 404s.
       */
      return (
        <>
          <Badge tone="info">Prepared, not shared</Badge>
          <span className="text-sm text-muted">
            &ldquo;{state.lesson.title}&rdquo; is approved and ready, but a lesson stays private
            to the teacher who wrote it. The office cannot open it unless she publishes it to the
            school library. Tell the substitute the title and the class, and ask her to publish it
            if she can be reached.
          </span>
          {extra}
        </>
      );

    case 'openable':
      return (
        <>
          <Badge tone="success">Ready to teach</Badge>
          <span className="text-sm text-muted">&ldquo;{state.lesson.title}&rdquo;</span>
          {/* The one control on this screen, and it is rendered only where the
              server will answer: either the caller's own lesson, or one in the
              shared library, which is exactly what `app_shared_lesson`
              resolves. Class Mode shows the pupil-facing projection — no
              teacher notes, no assessment guidance — which is the right amount
              for somebody standing in. */}
          <Link to={`/class/${state.lesson.id}`} className="btn btn-primary btn-sm">
            Open for the substitute
          </Link>
          {extra}
        </>
      );
  }
}
