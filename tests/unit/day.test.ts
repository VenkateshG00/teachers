/**
 * The teaching-day builder: recurring rules plus the three override kinds.
 */

import { describe, it, expect } from 'vitest';
import {
  buildTeachingDay, findCurrentPeriod, resolvePeriodPhase, minutesUntil,
} from '../../shared/day.js';
import type { ScheduleSlot, PeriodException, CalendarDay, ExtraPeriod } from '../../shared/day.js';
import { zonedInstant } from '../../shared/time.js';

const TZ = 'Asia/Kolkata';
// 2026-01-12 is a Monday.
const MONDAY = '2026-01-12';
const TUESDAY = '2026-01-13';

const slot = (over: Partial<ScheduleSlot> = {}): ScheduleSlot => ({
  id: 'slot-1',
  weekday: 'monday',
  startTime: '09:30',
  endTime: '10:10',
  classId: 'class-1',
  subjectId: 'subject-1',
  periodLabel: 'Period 1',
  room: 'Room 6A',
  activeFrom: null,
  activeUntil: null,
  ...over,
});

const build = (over: {
  date?: string;
  slots?: ScheduleSlot[];
  exceptions?: PeriodException[];
  calendarDays?: CalendarDay[];
  extraPeriods?: ExtraPeriod[];
} = {}) =>
  buildTeachingDay({
    date: over.date ?? MONDAY,
    timeZone: TZ,
    slots: over.slots ?? [slot()],
    exceptions: over.exceptions ?? [],
    calendarDays: over.calendarDays ?? [],
    extraPeriods: over.extraPeriods ?? [],
    plans: {},
  });

describe('recurring slots', () => {
  it('produces a period on a matching weekday', () => {
    const day = build();
    expect(day.periods).toHaveLength(1);
    expect(day.periods[0]?.startTime).toBe('09:30');
    expect(day.weekday).toBe('monday');
  });

  it('produces nothing on a non-matching weekday', () => {
    expect(build({ date: TUESDAY }).periods).toHaveLength(0);
  });

  it('respects the active window on both ends', () => {
    expect(build({ slots: [slot({ activeFrom: '2026-02-01' })] }).periods).toHaveLength(0);
    expect(build({ slots: [slot({ activeUntil: '2026-01-01' })] }).periods).toHaveLength(0);
    expect(
      build({ slots: [slot({ activeFrom: '2026-01-01', activeUntil: '2026-12-31' })] }).periods,
    ).toHaveLength(1);
  });

  it('orders periods by start time regardless of input order', () => {
    const day = build({
      slots: [
        slot({ id: 'c', startTime: '14:00', endTime: '14:40' }),
        slot({ id: 'a', startTime: '09:30', endTime: '10:10' }),
        slot({ id: 'b', startTime: '11:00', endTime: '11:40' }),
      ],
    });
    expect(day.periods.map((p) => p.startTime)).toEqual(['09:30', '11:00', '14:00']);
  });
});

describe('cancellation', () => {
  it('removes the period and records why', () => {
    const day = build({
      exceptions: [
        {
          id: 'e1', slotId: 'slot-1', originalDate: MONDAY, kind: 'cancelled',
          movedToDate: null, movedToStartTime: null, movedToEndTime: null,
          replacementSubjectId: null, note: 'Assembly',
        },
      ],
    });
    expect(day.periods).toHaveLength(0);
    expect(day.cancelled).toHaveLength(1);
    expect(day.cancelled[0]?.changed?.note).toBe('Assembly');
    expect(day.cancelled[0]?.changed?.originalDate).toBe(MONDAY);
  });
});

describe('moving a period', () => {
  const moved: PeriodException = {
    id: 'e1', slotId: 'slot-1', originalDate: MONDAY, kind: 'moved',
    movedToDate: TUESDAY, movedToStartTime: '11:00', movedToEndTime: '11:40',
    replacementSubjectId: null, note: 'Swapped with Science',
  };

  it('removes it from the original date', () => {
    const day = build({ exceptions: [moved] });
    expect(day.periods).toHaveLength(0);
    expect(day.cancelled[0]?.changed?.kind).toBe('moved');
  });

  it('adds it to the target date at the new time', () => {
    const day = build({ date: TUESDAY, exceptions: [moved] });
    expect(day.periods).toHaveLength(1);
    expect(day.periods[0]?.startTime).toBe('11:00');
    expect(day.periods[0]?.endTime).toBe('11:40');
  });

  it('PRESERVES the original date on the moved period', () => {
    // The brief requires "preserve what changed and the original period date".
    // This is the assertion that keeps that true.
    const day = build({ date: TUESDAY, exceptions: [moved] });
    expect(day.periods[0]?.changed?.originalDate).toBe(MONDAY);
    expect(day.periods[0]?.changed?.note).toBe('Swapped with Science');
  });

  it('falls back to the original times when the move does not restate them', () => {
    const day = build({
      date: TUESDAY,
      exceptions: [{ ...moved, movedToStartTime: null, movedToEndTime: null }],
    });
    expect(day.periods[0]?.startTime).toBe('09:30');
  });
});

describe('replacing a subject', () => {
  it('keeps the slot but swaps the subject and records the change', () => {
    const day = build({
      exceptions: [
        {
          id: 'e1', slotId: 'slot-1', originalDate: MONDAY, kind: 'replaced',
          movedToDate: null, movedToStartTime: null, movedToEndTime: null,
          replacementSubjectId: 'subject-cover', note: 'Cover lesson',
        },
      ],
    });
    expect(day.periods).toHaveLength(1);
    expect(day.periods[0]?.subjectId).toBe('subject-cover');
    expect(day.periods[0]?.changed?.kind).toBe('replaced');
  });
});

describe('calendar days', () => {
  it('a holiday removes every period and explains itself', () => {
    const day = build({
      calendarDays: [{ date: MONDAY, kind: 'holiday', label: 'Republic Day' }],
    });
    expect(day.isTeachingDay).toBe(false);
    expect(day.periods).toHaveLength(0);
    expect(day.cancelled[0]?.changed?.note).toContain('Republic Day');
  });

  it('an event day still teaches', () => {
    const day = build({
      calendarDays: [{ date: MONDAY, kind: 'event', label: 'Annual day rehearsal' }],
    });
    expect(day.isTeachingDay).toBe(true);
    expect(day.periods).toHaveLength(1);
  });
});

describe('extra periods', () => {
  it('appear on their date and sort with the rest', () => {
    const day = build({
      extraPeriods: [
        {
          id: 'x1', date: MONDAY, startTime: '08:00', endTime: '08:40',
          classId: 'class-2', subjectId: 'subject-2', periodLabel: 'Catch-up',
          room: null, note: 'Extra revision',
        },
      ],
    });
    expect(day.periods).toHaveLength(2);
    expect(day.periods[0]?.startTime).toBe('08:00');
    expect(day.periods[0]?.source).toBe('extra');
  });
});

describe('phase and the current period', () => {
  const at = (time: string): Date => zonedInstant(MONDAY, time, TZ);

  it('reports the phase from the clock', () => {
    const period = build().periods[0]!;
    expect(resolvePeriodPhase(period, at('08:00'), TZ)).toBe('upcoming');
    expect(resolvePeriodPhase(period, at('09:20'), TZ)).toBe('starting_soon');
    expect(resolvePeriodPhase(period, at('09:45'), TZ)).toBe('in_progress');
    expect(resolvePeriodPhase(period, at('10:30'), TZ)).toBe('finished');
  });

  it('treats the exact start and end boundaries correctly', () => {
    const period = build().periods[0]!;
    expect(resolvePeriodPhase(period, at('09:30'), TZ)).toBe('in_progress');
    // The period is over at its end time, not a minute later.
    expect(resolvePeriodPhase(period, at('10:10'), TZ)).toBe('finished');
  });

  it('picks the running period, then the next unfinished one', () => {
    const day = build({
      slots: [
        slot({ id: 'a', startTime: '09:30', endTime: '10:10' }),
        slot({ id: 'b', startTime: '11:00', endTime: '11:40' }),
      ],
    });
    expect(findCurrentPeriod(day, at('09:45'))?.period.slotId).toBe('a');
    expect(findCurrentPeriod(day, at('10:30'))?.period.slotId).toBe('b');
    // After the last period, there is no "current" — the UI shows end of day.
    expect(findCurrentPeriod(day, at('12:00'))).toBeNull();
  });

  it('counts the minutes until a period starts', () => {
    const period = build().periods[0]!;
    expect(minutesUntil(period, at('09:00'), TZ)).toBe(30);
    expect(minutesUntil(period, at('09:40'), TZ)).toBe(-10);
  });
});
