/**
 * Collapsing schedule rules into one concrete teaching day.
 *
 * Chalkwright's lesson (docs/REFERENCES.md §1) is that a schedule should be
 * normalised ONCE into a canonical day, and that every consumer should read that
 * canonical day rather than the rules. Today, the planner, Class Mode entry, the
 * reminder sweep and the offline download all call `buildTeachingDay`, so "the next
 * period" cannot mean one thing on the home screen and another in a notification.
 *
 * Three override kinds are kept separate, following the Obsidian planner's model:
 *   - calendar_days  — a whole date is a holiday / non-teaching day / event
 *   - period_exceptions — one slot on one date is cancelled, moved or replaced
 *   - extra periods  — a one-off period that is not in the weekly pattern
 */

import { minutesOfDay, weekdayOf, zonedParts } from './time.js';
import type { IsoDate, LocalTime } from './time.js';
import type { Weekday } from './constants.js';

/** A recurring weekly rule. */
export interface ScheduleSlot {
  readonly id: string;
  readonly weekday: Weekday;
  readonly startTime: LocalTime;
  readonly endTime: LocalTime;
  readonly classId: string;
  readonly subjectId: string;
  readonly periodLabel: string;
  readonly room: string | null;
  /** Rules can be retired without deleting history. */
  readonly activeFrom: IsoDate | null;
  readonly activeUntil: IsoDate | null;
}

export const EXCEPTION_KINDS = ['cancelled', 'moved', 'replaced'] as const;
export type ExceptionKind = (typeof EXCEPTION_KINDS)[number];

export interface PeriodException {
  readonly id: string;
  readonly slotId: string;
  /** The date the rule would have produced a period. Preserved even when moved. */
  readonly originalDate: IsoDate;
  readonly kind: ExceptionKind;
  /** For `moved`: where it went. */
  readonly movedToDate: IsoDate | null;
  readonly movedToStartTime: LocalTime | null;
  readonly movedToEndTime: LocalTime | null;
  /** For `replaced`: what replaced it. */
  readonly replacementSubjectId: string | null;
  readonly note: string | null;
}

export const CALENDAR_DAY_KINDS = ['holiday', 'non_teaching', 'event'] as const;
export type CalendarDayKind = (typeof CALENDAR_DAY_KINDS)[number];

export interface CalendarDay {
  readonly date: IsoDate;
  readonly kind: CalendarDayKind;
  readonly label: string;
}

/** A period that is not part of the weekly pattern — a cover lesson, a catch-up. */
export interface ExtraPeriod {
  readonly id: string;
  readonly date: IsoDate;
  readonly startTime: LocalTime;
  readonly endTime: LocalTime;
  readonly classId: string;
  readonly subjectId: string;
  readonly periodLabel: string;
  readonly room: string | null;
  readonly note: string | null;
}

/** Lesson attached to a period, if any. */
export interface PeriodPlan {
  readonly lessonId: string;
  readonly lessonTitle: string;
  readonly topicId: string | null;
  readonly status: 'draft' | 'approved' | 'archived';
  readonly offlineReady: boolean;
}

export type PeriodPhase = 'upcoming' | 'starting_soon' | 'in_progress' | 'finished';

export interface ResolvedPeriod {
  /** Stable within a day. `slot:<id>` or `extra:<id>` — used as a React key and in URLs. */
  readonly key: string;
  readonly source: 'slot' | 'extra';
  readonly slotId: string | null;
  readonly date: IsoDate;
  readonly startTime: LocalTime;
  readonly endTime: LocalTime;
  readonly classId: string;
  readonly subjectId: string;
  readonly periodLabel: string;
  readonly room: string | null;
  readonly plan: PeriodPlan | null;
  /** Set when an exception changed this period. Carries the original date forward. */
  readonly changed: {
    readonly kind: ExceptionKind;
    readonly originalDate: IsoDate;
    readonly note: string | null;
    /**
     * The exception's own id, so a teacher can undo it.
     *
     * Absent until now, which is why a mis-cancelled period was permanent:
     * `DELETE /api/exceptions/:id` existed, and the interface had no way to
     * name the exception it would delete. Null for a holiday, which is not an
     * exception row — a holiday is undone by un-marking the day.
     */
    readonly exceptionId: string | null;
  } | null;
}

export interface TeachingDay {
  readonly date: IsoDate;
  readonly weekday: Weekday;
  readonly timeZone: string;
  /** Non-null when the whole day is a holiday, a non-teaching day or an event. */
  readonly calendarDay: CalendarDay | null;
  readonly isTeachingDay: boolean;
  /** Ordered by start time. Cancelled periods are excluded; moved ones appear on their new date. */
  readonly periods: readonly ResolvedPeriod[];
  /** Periods the rules produced but an exception removed, kept so the UI can say so. */
  readonly cancelled: readonly ResolvedPeriod[];
}

export interface BuildTeachingDayInput {
  readonly date: IsoDate;
  readonly timeZone: string;
  readonly slots: readonly ScheduleSlot[];
  readonly exceptions: readonly PeriodException[];
  readonly calendarDays: readonly CalendarDay[];
  readonly extraPeriods: readonly ExtraPeriod[];
  /** Keyed by the ResolvedPeriod key the caller expects. */
  readonly plans: Readonly<Record<string, PeriodPlan>>;
}

function slotAppliesOn(slot: ScheduleSlot, date: IsoDate): boolean {
  if (slot.activeFrom && date < slot.activeFrom) return false;
  if (slot.activeUntil && date > slot.activeUntil) return false;
  return true;
}

/**
 * Builds the canonical day.
 *
 * Note the ordering: a `moved` exception removes the period from its original date
 * AND adds it to the target date. Both halves are computed here so that a caller
 * asking for either date sees a consistent answer, which is what "preserve what
 * changed and the original period date" requires.
 */
export function buildTeachingDay(input: BuildTeachingDayInput): TeachingDay {
  const { date, timeZone, slots, exceptions, calendarDays, extraPeriods, plans } = input;
  const weekday = weekdayOf(date);

  const calendarDay = calendarDays.find((c) => c.date === date) ?? null;
  const isTeachingDay = !calendarDay || calendarDay.kind === 'event';

  const periods: ResolvedPeriod[] = [];
  const cancelled: ResolvedPeriod[] = [];

  // 1. Periods the weekly pattern produces on this date, minus those an exception removed.
  for (const slot of slots) {
    if (slot.weekday !== weekday) continue;
    if (!slotAppliesOn(slot, date)) continue;

    const exception = exceptions.find((e) => e.slotId === slot.id && e.originalDate === date);
    const base = resolveFromSlot(slot, date, plans);

    if (!exception) {
      if (isTeachingDay) periods.push(base);
      else cancelled.push({ ...base, changed: holidayChange(calendarDay, date) });
      continue;
    }

    if (exception.kind === 'cancelled' || exception.kind === 'moved') {
      cancelled.push({
        ...base,
        changed: {
          kind: exception.kind,
          originalDate: date,
          note: exception.note,
          exceptionId: exception.id,
        },
      });
      continue;
    }

    // replaced: same time and class, a different subject.
    periods.push({
      ...base,
      subjectId: exception.replacementSubjectId ?? base.subjectId,
      changed: {
        kind: 'replaced',
        originalDate: date,
        note: exception.note,
        exceptionId: exception.id,
      },
    });
  }

  // 2. Periods moved ONTO this date from elsewhere.
  for (const exception of exceptions) {
    if (exception.kind !== 'moved' || exception.movedToDate !== date) continue;
    const slot = slots.find((s) => s.id === exception.slotId);
    if (!slot) continue;

    const key = `slot:${slot.id}:${date}`;
    periods.push({
      key,
      source: 'slot',
      slotId: slot.id,
      date,
      startTime: exception.movedToStartTime ?? slot.startTime,
      endTime: exception.movedToEndTime ?? slot.endTime,
      classId: slot.classId,
      subjectId: slot.subjectId,
      periodLabel: slot.periodLabel,
      room: slot.room,
      plan: plans[key] ?? null,
      changed: {
        kind: 'moved',
        originalDate: exception.originalDate,
        note: exception.note,
        exceptionId: exception.id,
      },
    });
  }

  // 3. One-off extra periods.
  for (const extra of extraPeriods) {
    if (extra.date !== date) continue;
    const key = `extra:${extra.id}`;
    periods.push({
      key,
      source: 'extra',
      slotId: null,
      date,
      startTime: extra.startTime,
      endTime: extra.endTime,
      classId: extra.classId,
      subjectId: extra.subjectId,
      periodLabel: extra.periodLabel,
      room: extra.room,
      plan: plans[key] ?? null,
      changed: null,
    });
  }

  periods.sort(byStartTime);
  cancelled.sort(byStartTime);

  return { date, weekday, timeZone, calendarDay, isTeachingDay, periods, cancelled };
}

function holidayChange(
  calendarDay: CalendarDay | null,
  date: IsoDate,
): ResolvedPeriod['changed'] {
  return {
    kind: 'cancelled',
    originalDate: date,
    note: calendarDay ? `${labelFor(calendarDay.kind)}: ${calendarDay.label}` : null,
    /*
     * Null: a holiday is not an exception row. It is undone by un-marking the
     * day, not by deleting an exception, and offering an undo that would
     * delete nothing is worse than offering none.
     */
    exceptionId: null,
  };
}

function labelFor(kind: CalendarDayKind): string {
  if (kind === 'holiday') return 'Holiday';
  if (kind === 'non_teaching') return 'Non-teaching day';
  return 'Event';
}

function resolveFromSlot(
  slot: ScheduleSlot,
  date: IsoDate,
  plans: Readonly<Record<string, PeriodPlan>>,
): ResolvedPeriod {
  const key = `slot:${slot.id}:${date}`;
  return {
    key,
    source: 'slot',
    slotId: slot.id,
    date,
    startTime: slot.startTime,
    endTime: slot.endTime,
    classId: slot.classId,
    subjectId: slot.subjectId,
    periodLabel: slot.periodLabel,
    room: slot.room,
    plan: plans[key] ?? null,
    changed: null,
  };
}

function byStartTime(a: ResolvedPeriod, b: ResolvedPeriod): number {
  const delta = minutesOfDay(a.startTime) - minutesOfDay(b.startTime);
  return delta !== 0 ? delta : a.key.localeCompare(b.key);
}

/** How soon before a period starts it counts as "starting soon", in minutes. */
export const STARTING_SOON_MINUTES = 15;

/**
 * Phase is DERIVED from the clock, never stored. Storing it would mean a cron job
 * to keep it true, and a stale row would send a teacher to the wrong lesson.
 */
export function resolvePeriodPhase(
  period: ResolvedPeriod,
  now: Date,
  timeZone: string,
): PeriodPhase {
  const here = zonedParts(now, timeZone);
  if (here.date < period.date) return 'upcoming';
  if (here.date > period.date) return 'finished';

  const start = minutesOfDay(period.startTime);
  const end = minutesOfDay(period.endTime);

  if (here.minutes >= end) return 'finished';
  if (here.minutes >= start) return 'in_progress';
  if (start - here.minutes <= STARTING_SOON_MINUTES) return 'starting_soon';
  return 'upcoming';
}

/**
 * The period Today highlights: the one running now, else the next one that has not
 * finished. Returns null once the teaching day is over, which Today renders as a
 * distinct end-of-day state rather than an empty list.
 */
export function findCurrentPeriod(
  day: TeachingDay,
  now: Date,
): { period: ResolvedPeriod; phase: PeriodPhase } | null {
  for (const period of day.periods) {
    const phase = resolvePeriodPhase(period, now, day.timeZone);
    if (phase !== 'finished') return { period, phase };
  }
  return null;
}

/** Minutes until a period starts. Negative once it has started. */
export function minutesUntil(period: ResolvedPeriod, now: Date, timeZone: string): number {
  const here = zonedParts(now, timeZone);
  const dayDelta = here.date === period.date ? 0 : here.date < period.date ? 1 : -1;
  if (dayDelta !== 0) return dayDelta * 24 * 60;
  return minutesOfDay(period.startTime) - here.minutes;
}
