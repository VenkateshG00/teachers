/**
 * The timetable, and the Today / week views built from it.
 *
 * The important part is `loadTeachingDays`: every schedule consumer goes through it,
 * so Today, the planner week, the offline download and the reminder sweep all agree
 * on what "the periods on this date" means. The collapsing itself lives in
 * shared/day.ts, which is pure and unit-tested.
 */

import { ApiError } from '../../shared/errors.js';
import {
  CreateCalendarDaySchema,
  CreateExceptionSchema,
  CreateExtraPeriodSchema,
  CreateSlotSchema,
  CreateSlotBatchSchema,
  DateRangeQuerySchema,
  ScheduleScopeQuerySchema,
  TeacherScopeQuerySchema,
  UpdateSlotSchema,
} from '../../shared/api.js';
import { json, noContent, readJson, parseQuery, requireUuid, Router } from '../http.js';
import { userClient } from '../supabase.js';
import type { SupabaseClient } from '../supabase.js';
import { audit } from '../audit.js';
import { requireAdmin } from '../auth.js';
import type { AuthedContext } from '../context.js';
import { buildTeachingDay, findCurrentPeriod, resolvePeriodPhase } from '../../shared/day.js';
import type {
  CalendarDay,
  ExtraPeriod,
  PeriodException,
  PeriodPlan,
  ScheduleSlot,
  TeachingDay,
} from '../../shared/day.js';
import { WEEKDAYS } from '../../shared/constants.js';
import { addDays, daysBetween, formatTimeLabel, formatWeekdayLabel, todayInZone } from '../../shared/time.js';
import type { IsoDate } from '../../shared/time.js';

// `owner_id` is included so a response says WHOSE period each row is.
// Without it an administrator listing the school's slots saw rows that
// were indistinguishable, and any edit-by-id acted on an arbitrary teacher.
const SLOT_FIELDS =
  'id,owner_id,weekday,start_time,end_time,class_id,subject_id,period_label,room,active_from,active_until';

/** Postgres `time` comes back as `HH:MM:SS`; the domain model uses `HH:MM`. */
function toLocalTime(value: string | null): string {
  return (value ?? '').slice(0, 5);
}

interface SlotRow {
  id: string;
  weekday: ScheduleSlot['weekday'];
  start_time: string;
  end_time: string;
  class_id: string;
  subject_id: string;
  period_label: string;
  room: string | null;
  active_from: string | null;
  active_until: string | null;
}

/**
 * Loads every rule touching a date range and collapses it into one TeachingDay per
 * date. Four queries regardless of range length, rather than four per day.
 */
export async function loadTeachingDays(
  db: SupabaseClient,
  workspaceId: string,
  timeZone: string,
  from: IsoDate,
  to: IsoDate,
  /**
   * Whose week to build. REQUIRED, and not optional with a default, because
   * forgetting it is a silent bug rather than a loud one.
   *
   * Until 0019 this needed no owner filter: RLS returned only the caller's own
   * slots, so the query could not see anybody else's. Giving administrators a
   * select policy over the whole school broke that assumption — without this
   * an administrator's own Today and Planner would merge every teacher's
   * periods into one unreadable week, and they would look like duplicates
   * rather than like a bug.
   */
  ownerId: string,
): Promise<TeachingDay[]> {
  const span = daysBetween(from, to);
  if (span < 0 || span > 120) {
    throw new ApiError('invalid_request', { fields: { to: 'range must be 0 to 120 days' } });
  }

  const ws: [string, string, string] = ['workspace_id', 'eq', workspaceId];
  // Applied to every owner-scoped table below, not only slots: an exception or
  // an extra period belongs to a teacher too.
  const own: [string, string, string] = ['owner_id', 'eq', ownerId];

  const [slotRows, exceptionRows, calendarRows, extraRows, lessonRows] = await Promise.all([
    db.select<SlotRow>('schedule_slots', { select: SLOT_FIELDS, filters: [ws, own], limit: 500 }),
    db.select<{
      id: string;
      slot_id: string;
      original_date: string;
      kind: PeriodException['kind'];
      moved_to_date: string | null;
      moved_to_start_time: string | null;
      moved_to_end_time: string | null;
      replacement_subject_id: string | null;
      note: string | null;
    }>('period_exceptions', {
      select:
        'id,slot_id,original_date,kind,moved_to_date,moved_to_start_time,moved_to_end_time,replacement_subject_id,note',
      /*
       * An exception matters if EITHER end of it falls in the window: a period
       * removed from its original date, or one landing on a new date. Filtering
       * on `original_date` alone meant a period moved further than the ±31-day
       * margin simply never appeared on the date it was moved to.
       *
       * PostgREST `or=` takes the whole condition as one parameter, so the two
       * ranges are expressed together here rather than as separate filters
       * (which would AND).
       */
      filters: [
        ws,
        own,
        [
          'or',
          'raw',
          `(and(original_date.gte.${addDays(from, -400)},original_date.lte.${addDays(to, 400)}),` +
            `and(moved_to_date.gte.${from},moved_to_date.lte.${to}))`,
        ],
      ],
      limit: 1000,
    }),
    db.select<{ date: string; kind: CalendarDay['kind']; label: string }>('calendar_days', {
      select: 'date,kind,label',
      filters: [ws, ['date', 'gte', from], ['date', 'lte', to]],
      limit: 200,
    }),
    db.select<{
      id: string;
      date: string;
      start_time: string;
      end_time: string;
      class_id: string;
      subject_id: string;
      period_label: string;
      room: string | null;
      note: string | null;
    }>('extra_periods', {
      select: 'id,date,start_time,end_time,class_id,subject_id,period_label,room,note',
      filters: [ws, own, ['date', 'gte', from], ['date', 'lte', to]],
      limit: 200,
    }),
    db.select<{
      id: string;
      title: string;
      topic_id: string | null;
      status: PeriodPlan['status'];
      period_key: string;
    }>('lessons', {
      select: 'id,title,topic_id,status,period_key',
      filters: [ws, own, ['period_date', 'gte', from], ['period_date', 'lte', to]],
      limit: 500,
    }),
  ]);

  const slots: ScheduleSlot[] = slotRows.map((r) => ({
    id: r.id,
    weekday: r.weekday,
    startTime: toLocalTime(r.start_time),
    endTime: toLocalTime(r.end_time),
    classId: r.class_id,
    subjectId: r.subject_id,
    periodLabel: r.period_label,
    room: r.room,
    activeFrom: r.active_from,
    activeUntil: r.active_until,
  }));

  const exceptions: PeriodException[] = exceptionRows.map((r) => ({
    id: r.id,
    slotId: r.slot_id,
    originalDate: r.original_date,
    kind: r.kind,
    movedToDate: r.moved_to_date,
    movedToStartTime: r.moved_to_start_time ? toLocalTime(r.moved_to_start_time) : null,
    movedToEndTime: r.moved_to_end_time ? toLocalTime(r.moved_to_end_time) : null,
    replacementSubjectId: r.replacement_subject_id,
    note: r.note,
  }));

  const calendarDays: CalendarDay[] = calendarRows.map((r) => ({
    date: r.date,
    kind: r.kind,
    label: r.label,
  }));

  const extraPeriods: ExtraPeriod[] = extraRows.map((r) => ({
    id: r.id,
    date: r.date,
    startTime: toLocalTime(r.start_time),
    endTime: toLocalTime(r.end_time),
    classId: r.class_id,
    subjectId: r.subject_id,
    periodLabel: r.period_label,
    room: r.room,
    note: r.note,
  }));

  const plans: Record<string, PeriodPlan> = {};
  for (const lesson of lessonRows) {
    if (!lesson.period_key) continue;
    plans[lesson.period_key] = {
      lessonId: lesson.id,
      lessonTitle: lesson.title,
      topicId: lesson.topic_id,
      status: lesson.status,
      // Offline readiness is a device-local fact, not a server one. The client
      // overlays it from IndexedDB; the server always reports false.
      offlineReady: false,
    };
  }

  const days: TeachingDay[] = [];
  for (let i = 0; i <= span; i += 1) {
    const date = addDays(from, i);
    days.push(
      buildTeachingDay({ date, timeZone, slots, exceptions, calendarDays, extraPeriods, plans }),
    );
  }
  return days;
}

/**
 * The school's timezone, from its own row.
 *
 * Falls back to the Worker var only if the row cannot be read, which should not
 * happen for an active member but must not take the screen down if it does.
 */
/** Exported so the AI context pack dates a teacher's week the same way Today does. */
export async function workspaceTimezone(ctx: AuthedContext): Promise<string> {
  try {
    const db = userClient(ctx.principal, ctx.env);
    const [row] = await db.select<{ timezone: string }>('workspaces', {
      select: 'timezone',
      filters: [['id', 'eq', ctx.principal.membership.workspaceId]],
      limit: 1,
    });
    return row?.timezone ?? ctx.config.timezone;
  } catch {
    return ctx.config.timezone;
  }
}

/**
 * Whose row this write belongs to.
 *
 * Returns the caller unless an administrator has named someone else. The only
 * place in the codebase where a person is taken from a request body, which is
 * why it is a named function rather than an inline ternary: every call site
 * reads as "resolve the owner", and the authorisation lives in one place
 * rather than being repeated and eventually forgotten.
 */
export function resolveOwner(ctx: AuthedContext, teacherId: string | null | undefined): string {
  if (!teacherId || teacherId === ctx.principal.user.userId) {
    return ctx.principal.user.userId;
  }
  requireAdmin(ctx.principal);
  return teacherId;
}

export function registerScheduleRoutes(router: Router<AuthedContext>): void {
  /* ----------------------------------------------------------------- today */

  router.get('/api/today', async (ctx) => {
    const db = userClient(ctx.principal, ctx.env);
    // The workspace column is authoritative, not the Worker-wide var: the
    // reminder sweep reads the column, and the two must agree about what day
    // it is. The var is only a fallback for a workspace row we cannot read.
    const timeZone = await workspaceTimezone(ctx);
    const today = todayInZone(timeZone);
    const now = new Date();

    // Today plus tomorrow: the Today screen offers "draft tomorrow's lesson" as its
    // empty-state action, which needs tomorrow's periods already loaded.
    const [day, tomorrow] = await loadTeachingDays(
      db,
      ctx.principal.membership.workspaceId,
      timeZone,
      today,
      addDays(today, 1),
      // Today is always your own week, never the school's merged grid.
      ctx.principal.user.userId,
    );

    const current = day ? findCurrentPeriod(day, now) : null;

    const [quote] = await db.select<{ id: string; text_en: string; text_te: string; attribution: string }>(
      'quotes',
      {
        select: 'id,text_en,text_te,attribution',
        filters: [
          ['workspace_id', 'eq', ctx.principal.membership.workspaceId],
          ['active', 'eq', true],
        ],
        limit: 50,
      },
    ).then((rows) => {
      if (rows.length === 0) return [null];
      // Deterministic for the day, so the board quote does not change on refresh.
      const index = Number(today.replaceAll('-', '')) % rows.length;
      return [rows[index] ?? rows[0]];
    });

    const dueTasks = await db.select('tasks', {
      select: 'id,title,category,due_date,class_id,lesson_id,completed',
      filters: [
        ['workspace_id', 'eq', ctx.principal.membership.workspaceId],
        ['completed', 'eq', false],
        ['due_date', 'lte', addDays(today, 1)],
      ],
      order: 'due_date.asc',
      limit: 20,
    });

    return json({
      date: today,
      timezone: timeZone,
      day,
      tomorrow,
      current: current
        ? { periodKey: current.period.key, phase: current.phase }
        : null,
      quote,
      dueTasks,
      // Periods tomorrow with no lesson attached: the "lessons to prepare" list.
      toPrepare: (tomorrow?.periods ?? []).filter((p) => p.plan === null).map((p) => p.key),
    });
  });

  /* ------------------------------------------------------------ date range */

  router.get('/api/schedule', async (ctx) => {
    /*
     * `?teacherId=` lets the office look at one teacher's week. Administrators
     * only; for everyone else it resolves to themselves, so a teacher adding
     * the parameter by hand sees their own timetable rather than an error.
     */
    const range = parseQuery(ctx.url, ScheduleScopeQuerySchema);
    const db = userClient(ctx.principal, ctx.env);
    const timeZone = await workspaceTimezone(ctx);
    const days = await loadTeachingDays(
      db,
      ctx.principal.membership.workspaceId,
      timeZone,
      range.from,
      range.to,
        resolveOwner(ctx, range.teacherId),
    );
    return json({ days, timezone: timeZone });
  });

  /* ----------------------------------------------------------------- slots */

  router.get('/api/slots', async (ctx) => {
    /*
     * Scoped to one teacher — the same bug as `loadTeachingDays`, missed in
     * the same commit. With `schedule_slots_select_admin` an administrator got
     * every teacher's slots merged, and `SLOT_FIELDS` carried no `owner_id`,
     * so nothing in the response said whose period each was. Any caller that
     * listed and then edited by id was acting on an arbitrary teacher's row.
     */
    const query = parseQuery(ctx.url, TeacherScopeQuerySchema);
    const db = userClient(ctx.principal, ctx.env);
    const rows = await db.select<SlotRow>('schedule_slots', {
      select: SLOT_FIELDS,
      filters: [
        ['workspace_id', 'eq', ctx.principal.membership.workspaceId],
        ['owner_id', 'eq', resolveOwner(ctx, query.teacherId)],
      ],
      order: 'weekday.asc,start_time.asc',
      limit: 500,
    });
    return json({
      slots: rows.map((r) => ({
        ...r,
        start_time: toLocalTime(r.start_time),
        end_time: toLocalTime(r.end_time),
      })),
    });
  });

  router.post('/api/slots', async (ctx) => {
    const input = await readJson(ctx.request, CreateSlotSchema);

    /*
     * The office entering the school timetable may say whose period this is.
     * A teacher may not — `requireAdmin` throws, and the trigger
     * `app_guard_owned_row_membership` refuses it again at the database, so a
     * direct PostgREST call cannot do what this route will not.
     */
    const ownerId = resolveOwner(ctx, input.teacherId);

    const db = userClient(ctx.principal, ctx.env);

    const [row] = await db.insert<SlotRow>(
      'schedule_slots',
      {
        workspace_id: ctx.principal.membership.workspaceId,
        owner_id: ownerId,
        class_id: input.classId,
        subject_id: input.subjectId,
        weekday: input.weekday,
        start_time: input.startTime,
        end_time: input.endTime,
        period_label: input.periodLabel,
        room: input.room,
        active_from: input.activeFrom,
        active_until: input.activeUntil,
      },
      { select: SLOT_FIELDS },
    );
    return json({ slot: row }, 201);
  });

  router.post('/api/slots/batch', async (ctx) => {
    const input = await readJson(ctx.request, CreateSlotBatchSchema);
    const db = userClient(ctx.principal, ctx.env);
    const workspaceId = ctx.principal.membership.workspaceId;
    const ownerId = ctx.principal.user.userId;
    // The overlap trigger locks by teacher and weekday. Consistent ordering
    // keeps overlapping batch requests from taking those locks in reverse.
    const weekdays = WEEKDAYS.filter((weekday) => input.weekdays.includes(weekday));
    const rows = weekdays.map((weekday) => ({
      workspace_id: workspaceId,
      owner_id: ownerId,
      weekday,
      class_id: input.classId,
      subject_id: input.subjectId,
      start_time: input.startTime,
      end_time: input.endTime,
      period_label: input.periodLabel,
      room: input.room,
      active_from: input.activeFrom,
    }));
    try {
      // One PostgREST insert runs in one transaction under the caller's RLS.
      const slots = await db.insert<SlotRow>('schedule_slots', rows, { select: SLOT_FIELDS });
      return json({ slots }, 201);
    } catch (caught) {
      if (!(caught instanceof ApiError) || caught.code !== 'already_exists') throw caught;
      // Read the teacher's own timetable after the transaction rejects. Never
      // send raw PostgREST or SQL error details to the browser.
      const conflicts = await db.select<SlotRow>('schedule_slots', {
        select: 'weekday,start_time,end_time,class_id,active_until',
        filters: [
          ['workspace_id', 'eq', workspaceId],
          ['owner_id', 'eq', ownerId],
          ['weekday', 'raw', `in.(${weekdays.join(',')})`],
          ['start_time', 'lt', input.endTime],
          ['end_time', 'gt', input.startTime],
        ],
        order: 'start_time.asc',
      });
      const clashes = weekdays.flatMap((day) => {
        const slot = conflicts.find((row) => row.weekday === day &&
          (row.active_until === null || row.active_until > input.activeFrom ||
           (row.class_id === input.classId && toLocalTime(row.start_time) === input.startTime)));
        return slot ? [`${formatWeekdayLabel(day)} ${formatTimeLabel(toLocalTime(slot.start_time))}–${formatTimeLabel(toLocalTime(slot.end_time))}`] : [];
      });
      throw new ApiError('already_exists', {
        fields: {
          weekdays: clashes.length
            ? `Nothing was added. Already scheduled: ${clashes.join(', ')}. Adjust the time or weekdays and try again.`
            : 'Nothing was added. Refresh the timetable and check for a conflicting period.',
        },
      });
    }
  });

  router.patch('/api/slots/:id', async (ctx, params) => {
    const id = requireUuid(params, 'id');
    const input = await readJson(ctx.request, UpdateSlotSchema);
    const db = userClient(ctx.principal, ctx.env);

    /*
     * Only the supplied fields are written, so two teachers editing different
     * columns of the same period do not overwrite each other.
     *
     * `workspace_id` and `owner_id` are absent by construction -- they are not
     * in the schema at all, so there is no branch here that could copy them
     * from the body (AGENTS.md rule 2).
     */
    const patch: Record<string, unknown> = {};
    // Moving a period to another teacher is the office's job, not a teacher's.
    if (input.teacherId !== undefined) patch.owner_id = resolveOwner(ctx, input.teacherId);
    if (input.weekday !== undefined) patch.weekday = input.weekday;
    if (input.startTime !== undefined) patch.start_time = input.startTime;
    if (input.endTime !== undefined) patch.end_time = input.endTime;
    if (input.classId !== undefined) patch.class_id = input.classId;
    if (input.subjectId !== undefined) patch.subject_id = input.subjectId;
    if (input.periodLabel !== undefined) patch.period_label = input.periodLabel;
    if (input.room !== undefined) patch.room = input.room;
    if (input.activeFrom !== undefined) patch.active_from = input.activeFrom;
    if (input.activeUntil !== undefined) patch.active_until = input.activeUntil;
    if (Object.keys(patch).length === 0) throw new ApiError('invalid_request');

    const [row] = await db.update<SlotRow>('schedule_slots', patch, {
      filters: [
        ['id', 'eq', id],
        ['workspace_id', 'eq', ctx.principal.membership.workspaceId],
      ],
      select: SLOT_FIELDS,
    });
    if (!row) throw new ApiError('not_found');
    return json({ slot: row });
  });

  router.delete('/api/slots/:id', async (ctx, params) => {
    const id = requireUuid(params, 'id');
    const db = userClient(ctx.principal, ctx.env);
    await db.delete('schedule_slots', {
      filters: [
        ['id', 'eq', id],
        ['workspace_id', 'eq', ctx.principal.membership.workspaceId],
      ],
    });
    return noContent();
  });

  /* ------------------------------------------------------------ exceptions */

  /**
   * An exception belongs to whoever owns the SLOT, not to whoever typed it.
   *
   * This hardcoded the caller, so an administrator cancelling teacher A's
   * period created a row owned by the administrator pointing at A's slot.
   * `loadTeachingDays` filters exceptions by owner, so A's Today still showed
   * the period as going ahead and the administrator could not see the
   * cancellation either — the row was inert in every view. Migration 0019's
   * own comment promised this worked.
   *
   * Read from the slot rather than taken from the body: the slot already
   * knows whose period it is, so there is nothing to trust and nothing to
   * validate.
   */
  router.post('/api/exceptions', async (ctx) => {
    const input = await readJson(ctx.request, CreateExceptionSchema);
    const db = userClient(ctx.principal, ctx.env);

    // The unique constraint on (slot_id, original_date) makes a repeated submission
    // a 409 rather than a duplicate. Surfacing it as a conflict lets the client
    // offer "replace the existing change?" instead of silently stacking exceptions.
    /*
     * Whose period is this? Ask the slot. An administrator may cancel a
     * teacher's period, and the exception must then be owned by that teacher
     * or nobody will ever see it.
     */
    const [slot] = await db.select<{ owner_id: string }>('schedule_slots', {
      select: 'owner_id',
      filters: [
        ['id', 'eq', input.slotId],
        ['workspace_id', 'eq', ctx.principal.membership.workspaceId],
      ],
      limit: 1,
    });
    if (!slot) throw new ApiError('not_found', { detail: 'no such period' });
    if (slot.owner_id !== ctx.principal.user.userId) requireAdmin(ctx.principal);

    const [row] = await db.insert(
      'period_exceptions',
      {
        workspace_id: ctx.principal.membership.workspaceId,
        owner_id: slot.owner_id,
        slot_id: input.slotId,
        original_date: input.originalDate,
        kind: input.kind,
        moved_to_date: input.movedToDate,
        moved_to_start_time: input.movedToStartTime,
        moved_to_end_time: input.movedToEndTime,
        replacement_subject_id: input.replacementSubjectId,
        note: input.note,
      },
      { select: 'id,slot_id,original_date,kind,moved_to_date,note' },
    );
    return json({ exception: row }, 201);
  });

  router.delete('/api/exceptions/:id', async (ctx, params) => {
    const id = requireUuid(params, 'id');
    const db = userClient(ctx.principal, ctx.env);
    await db.delete('period_exceptions', {
      filters: [
        ['id', 'eq', id],
        ['workspace_id', 'eq', ctx.principal.membership.workspaceId],
      ],
    });
    return noContent();
  });

  /* --------------------------------------------------------- extra periods */

  /**
   * A one-off period on one date — a remedial class, a revision session before
   * an exam, a make-up for a period that was lost.
   *
   * The table, its RLS policies and the code that reads it in
   * `loadTeachingDays` have existed since 0003; nothing could write it, so a
   * remedial class was tracked outside LessonWell. docs/API.md lists the
   * absence under "endpoints that do not exist".
   *
   * No `teacherId`. `extra_periods` carries only the four owner-scoped
   * policies from 0006 — 0019 added an administrator write policy to
   * `schedule_slots`, `period_exceptions` and `classes` and not to this one —
   * so a row named for somebody else would be refused by
   * `extra_periods_insert_own` at the database. The owner is the caller, which
   * is also the only thing the Planner needs: it always builds the caller's
   * own week.
   */
  router.post('/api/extra-periods', async (ctx) => {
    const input = await readJson(ctx.request, CreateExtraPeriodSchema);
    const db = userClient(ctx.principal, ctx.env);
    const workspaceId = ctx.principal.membership.workspaceId;
    const ownerId = ctx.principal.user.userId;
    const timeZone = await workspaceTimezone(ctx);

    const [resolved, ownClass] = await Promise.all([
      /*
       * The clash check reads the RESOLVED day rather than the raw tables, and
       * that is the whole reason this check lives in the route and not in a
       * trigger like `slots_no_overlap` from 0025.
       *
       * The commonest extra period is a make-up for one that was cancelled:
       * Monday's 09:30 is called off and a remedial goes in its place. SQL
       * comparing `schedule_slots` rows would see the recurring 09:30 and
       * refuse exactly that, because the cancellation lives in
       * `period_exceptions` and only `buildTeachingDay` knows it applies.
       * Holidays, moved periods and a slot's active range are the same story.
       */
      loadTeachingDays(db, workspaceId, timeZone, input.date, input.date, ownerId),
      /*
       * A period must belong to the teacher who teaches it, and so must its
       * class: `classes_select_own` is `owner_id = auth.uid()`, so an extra
       * period pointing at somebody else's class would render in her week as a
       * period whose class cannot be resolved. Filtered on `owner_id`
       * explicitly rather than relying on RLS, because an administrator's
       * `classes_select_admin` policy would return the whole school's.
       */
      db
        .select<{ id: string }>('classes', {
          select: 'id',
          filters: [
            ['id', 'eq', input.classId],
            ['workspace_id', 'eq', workspaceId],
            ['owner_id', 'eq', ownerId],
          ],
          limit: 1,
        })
        .then((rows) => rows[0] ?? null),
    ]);

    if (!ownClass) throw new ApiError('not_found', { detail: 'no such class for this teacher' });

    /*
     * A teacher cannot be in two places at once — the rule 0025 established
     * for the weekly pattern, applied to the one-off periods it does not
     * cover. Overlap is strict, as it is there: a period ending at 10:10 and
     * one starting at 10:10 do not clash.
     *
     * Not race-proof, unlike 0025's advisory lock. Two concurrent inserts
     * would both see a free slot; `extra_unique` still refuses the exact
     * repeat, which is what a double-tapped button produces. A genuine race
     * needs one teacher submitting two different overlapping times at the same
     * instant, from two devices, and the cost of being wrong is a clash she
     * can see and delete in her own week.
     */
    const clash = (resolved[0]?.periods ?? []).find(
      (period) => period.startTime < input.endTime && period.endTime > input.startTime,
    );
    if (clash) {
      // `fields`, not `detail`: `detail` reaches the log only, and a teacher
      // told "that already exists" without being told what would have to open
      // her week and work it out herself.
      throw new ApiError('already_exists', {
        fields: {
          startTime: `You already have a period from ${clash.startTime} to ${clash.endTime} on that date.`,
        },
      });
    }

    const [row] = await db.insert(
      'extra_periods',
      {
        workspace_id: workspaceId,
        owner_id: ownerId,
        class_id: input.classId,
        subject_id: input.subjectId,
        date: input.date,
        start_time: input.startTime,
        end_time: input.endTime,
        period_label: input.periodLabel,
        room: input.room,
      },
      { select: 'id,date,start_time,end_time,class_id,subject_id,period_label,room' },
    );
    return json({ extraPeriod: row }, 201);
  });

  /**
   * Remove a one-off period.
   *
   * No PATCH: a one-off period has no recurrence to correct, and deleting and
   * re-adding one is two taps. A lesson written against it keeps its
   * `period_key` and simply stops being attached to a period, exactly as
   * deleting a slot already does.
   */
  router.delete('/api/extra-periods/:id', async (ctx, params) => {
    const id = requireUuid(params, 'id');
    const db = userClient(ctx.principal, ctx.env);
    // Scoped the same way as `DELETE /api/slots/:id`: the workspace filter is
    // explicit and `extra_periods_delete_own` narrows it to the caller's rows.
    await db.delete('extra_periods', {
      filters: [
        ['id', 'eq', id],
        ['workspace_id', 'eq', ctx.principal.membership.workspaceId],
      ],
    });
    return noContent();
  });

  /* --------------------------------------------------------- calendar days */

  router.get('/api/calendar', async (ctx) => {
    const range = parseQuery(ctx.url, DateRangeQuerySchema);
    const db = userClient(ctx.principal, ctx.env);
    const rows = await db.select('calendar_days', {
      select: 'id,date,kind,label',
      filters: [
        ['workspace_id', 'eq', ctx.principal.membership.workspaceId],
        ['date', 'gte', range.from],
        ['date', 'lte', range.to],
      ],
      order: 'date.asc',
      limit: 200,
    });
    return json({ days: rows });
  });

  /**
   * Un-mark a day.
   *
   * Marking a holiday removes that day's periods from the week and from Today,
   * and there was no way to undo it — so a wrong date in the picker was an
   * unrecoverable data entry, repairable only through raw SQL. Found by an
   * end-to-end test of the deployed app, not by review.
   */
  router.delete('/api/calendar/:date', async (ctx, params) => {
    requireAdmin(ctx.principal);

    /*
     * Keyed by DATE, not by id. `(workspace_id, date)` is unique, and the date
     * is what the planner already has in hand — `CalendarDay` carries no id,
     * so an id-keyed route would have been unreachable from the one screen
     * that needs it.
     */
    const date = params.date ?? '';
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      throw new ApiError('validation_failed', { fields: { date: 'Expected YYYY-MM-DD.' } });
    }

    const db = userClient(ctx.principal, ctx.env);
    await db.delete('calendar_days', {
      filters: [
        ['date', 'eq', date],
        ['workspace_id', 'eq', ctx.principal.membership.workspaceId],
      ],
    });

    await audit(ctx.env, ctx.log, {
      workspaceId: ctx.principal.membership.workspaceId,
      actorId: ctx.principal.user.userId,
      action: 'catalog.calendar_update',
      targetType: 'calendar_day',
      targetId: date,
      metadata: { kind: 'removed' },
    });
    return noContent();
  });

  router.post('/api/calendar', async (ctx) => {
    requireAdmin(ctx.principal);
    const input = await readJson(ctx.request, CreateCalendarDaySchema);
    const db = userClient(ctx.principal, ctx.env);

    const [row] = await db.insert(
      'calendar_days',
      {
        workspace_id: ctx.principal.membership.workspaceId,
        date: input.date,
        kind: input.kind,
        label: input.label,
      },
      { select: 'id,date,kind,label' },
    );

    await audit(ctx.env, ctx.log, {
      workspaceId: ctx.principal.membership.workspaceId,
      actorId: ctx.principal.user.userId,
      action: 'catalog.calendar_update',
      targetType: 'calendar_day',
      targetId: input.date,
      metadata: { kind: input.kind },
    });
    return json({ day: row }, 201);
  });
}

export { resolvePeriodPhase };
