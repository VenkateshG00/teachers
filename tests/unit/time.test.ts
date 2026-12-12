/**
 * Timezone handling.
 *
 * The school runs in one IANA zone and schedule rules are stored as local
 * "HH:MM". These tests pin the conversion both ways, including a half-hour
 * offset (Asia/Kolkata) and a daylight-saving transition, because getting this
 * wrong means a teacher is sent to the wrong lesson.
 */

import { describe, it, expect } from 'vitest';
import {
  isIsoDate, isLocalTime, minutesOfDay, formatMinutes, zonedParts, zonedInstant,
  todayInZone, weekdayOf, addDays, daysBetween, startOfWeek, weekDates,
  formatTimeLabel, relativeMinutes, partOfDay,
} from '../../shared/time.js';

describe('validation', () => {
  it('accepts real dates and rejects impossible ones', () => {
    expect(isIsoDate('2026-01-12')).toBe(true);
    expect(isIsoDate('2024-02-29')).toBe(true); // a real leap day
    expect(isIsoDate('2026-02-30')).toBe(false);
    expect(isIsoDate('2026-13-01')).toBe(false);
    expect(isIsoDate('12-01-2026')).toBe(false);
    expect(isIsoDate('')).toBe(false);
  });

  it('accepts 24-hour times and rejects the rest', () => {
    expect(isLocalTime('00:00')).toBe(true);
    expect(isLocalTime('23:59')).toBe(true);
    expect(isLocalTime('24:00')).toBe(false);
    expect(isLocalTime('9:30')).toBe(false);
    expect(isLocalTime('09:60')).toBe(false);
  });
});

describe('minutes', () => {
  it('converts both ways', () => {
    expect(minutesOfDay('09:30')).toBe(570);
    expect(formatMinutes(570)).toBe('09:30');
    expect(formatMinutes(0)).toBe('00:00');
  });

  it('clamps rather than wrapping past midnight', () => {
    expect(formatMinutes(-10)).toBe('00:00');
    expect(formatMinutes(99_999)).toBe('23:59');
  });
});

describe('Asia/Kolkata, a half-hour offset', () => {
  const TZ = 'Asia/Kolkata'; // UTC+05:30, no daylight saving

  it('reads an instant as local parts', () => {
    // 2026-01-12T04:00:00Z is 09:30 in Kolkata.
    const parts = zonedParts(new Date('2026-01-12T04:00:00Z'), TZ);
    expect(parts.date).toBe('2026-01-12');
    expect(parts.time).toBe('09:30');
    expect(parts.weekday).toBe('monday');
    expect(parts.minutes).toBe(570);
  });

  it('converts local wall-clock back to the right instant', () => {
    const instant = zonedInstant('2026-01-12', '09:30', TZ);
    expect(instant.toISOString()).toBe('2026-01-12T04:00:00.000Z');
  });

  it('round-trips every hour of a day', () => {
    for (let hour = 0; hour < 24; hour += 1) {
      const time = `${String(hour).padStart(2, '0')}:15`;
      const instant = zonedInstant('2026-06-15', time, TZ);
      expect(zonedParts(instant, TZ).time).toBe(time);
    }
  });

  it('handles a date where local and UTC days differ', () => {
    // 23:30 in Kolkata is 18:00 UTC the same day, but 00:30 local is the
    // previous UTC day — the case that breaks naive offset arithmetic.
    const lateNight = zonedInstant('2026-01-12', '00:30', TZ);
    expect(lateNight.toISOString()).toBe('2026-01-11T19:00:00.000Z');
    expect(zonedParts(lateNight, TZ).date).toBe('2026-01-12');
  });
});

describe('a zone with daylight saving', () => {
  const TZ = 'Europe/London';

  it('resolves a time in winter and the same time in summer', () => {
    expect(zonedInstant('2026-01-15', '09:00', TZ).toISOString()).toBe('2026-01-15T09:00:00.000Z');
    // BST: 09:00 local is 08:00 UTC.
    expect(zonedInstant('2026-07-15', '09:00', TZ).toISOString()).toBe('2026-07-15T08:00:00.000Z');
  });

  it('still produces a usable instant across a clock change', () => {
    // The brief requires the timetable to render on a clock-change morning.
    // 01:30 on a spring-forward date does not exist; the nearest valid instant
    // is returned rather than an exception.
    const instant = zonedInstant('2026-03-29', '01:30', TZ);
    expect(Number.isNaN(instant.getTime())).toBe(false);
  });
});

describe('calendar arithmetic', () => {
  it('knows the weekday of a date', () => {
    expect(weekdayOf('2026-01-12')).toBe('monday');
    expect(weekdayOf('2026-01-18')).toBe('sunday');
  });

  it('adds and subtracts days across month and year boundaries', () => {
    expect(addDays('2026-01-31', 1)).toBe('2026-02-01');
    expect(addDays('2026-01-01', -1)).toBe('2025-12-31');
    expect(addDays('2024-02-28', 1)).toBe('2024-02-29');
  });

  it('counts days between dates', () => {
    expect(daysBetween('2026-01-12', '2026-01-19')).toBe(7);
    expect(daysBetween('2026-01-19', '2026-01-12')).toBe(-7);
    expect(daysBetween('2026-01-12', '2026-01-12')).toBe(0);
  });

  it('finds the Monday of a week and lists its dates', () => {
    expect(startOfWeek('2026-01-15')).toBe('2026-01-12');
    expect(startOfWeek('2026-01-18')).toBe('2026-01-12');
    const week = weekDates('2026-01-15');
    expect(week).toHaveLength(7);
    expect(week[0]).toBe('2026-01-12');
    expect(week[6]).toBe('2026-01-18');
  });

  it('reports today in the school zone', () => {
    const date = todayInZone('Asia/Kolkata', new Date('2026-01-11T20:00:00Z'));
    // 20:00 UTC is 01:30 the NEXT day in Kolkata.
    expect(date).toBe('2026-01-12');
  });
});

describe('labels', () => {
  it('formats a 12-hour clock', () => {
    expect(formatTimeLabel('09:30')).toBe('9:30 am');
    expect(formatTimeLabel('13:05')).toBe('1:05 pm');
    expect(formatTimeLabel('00:00')).toBe('12:00 am');
    expect(formatTimeLabel('12:00')).toBe('12:00 pm');
  });

  it('describes a relative time', () => {
    expect(relativeMinutes(0)).toBe('now');
    expect(relativeMinutes(25)).toBe('in 25 min');
    expect(relativeMinutes(-10)).toBe('10 min ago');
    expect(relativeMinutes(120)).toBe('in 2 h');
  });
});

describe('the header greeting\'s time of day', () => {
  it('names the four ordinary parts of a day, at their boundaries', () => {
    expect(partOfDay(0)).toBe('night'); // midnight
    expect(partOfDay(4 * 60 + 59)).toBe('night');
    expect(partOfDay(5 * 60)).toBe('morning');
    expect(partOfDay(11 * 60 + 59)).toBe('morning');
    expect(partOfDay(12 * 60)).toBe('afternoon');
    expect(partOfDay(16 * 60 + 59)).toBe('afternoon');
    expect(partOfDay(17 * 60)).toBe('evening');
    expect(partOfDay(20 * 60 + 59)).toBe('evening');
    expect(partOfDay(21 * 60)).toBe('night');
    expect(partOfDay(23 * 60 + 59)).toBe('night');
  });

  it('never throws on an out-of-range minute, wrapping instead', () => {
    expect(partOfDay(-30)).toBe(partOfDay(1440 - 30));
    expect(partOfDay(1440 + 30)).toBe(partOfDay(30));
  });
});
