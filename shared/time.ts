/**
 * Date and time helpers for a school that lives in one IANA timezone.
 *
 * Design decision (ADR-003): schedule rules are stored as a weekday plus a local
 * "HH:MM" string, never as an instant. A school's "period 3 starts at 11:15" does
 * not move when the clock changes, so storing instants would mean rewriting every
 * row at a DST boundary. Instants are computed on read, from the workspace timezone.
 */

import { WEEKDAYS, type Weekday } from './constants.js';

/** `YYYY-MM-DD`. */
export type IsoDate = string;
/** `HH:MM` on a 24-hour clock. */
export type LocalTime = string;

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const LOCAL_TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

export function isIsoDate(value: unknown): value is IsoDate {
  if (typeof value !== 'string' || !ISO_DATE_RE.test(value)) return false;
  // Reject 2026-02-31 and friends: round-tripping catches overflow.
  const [y, m, d] = value.split('-').map(Number) as [number, number, number];
  const probe = new Date(Date.UTC(y, m - 1, d));
  return (
    probe.getUTCFullYear() === y && probe.getUTCMonth() === m - 1 && probe.getUTCDate() === d
  );
}

export function isLocalTime(value: unknown): value is LocalTime {
  return typeof value === 'string' && LOCAL_TIME_RE.test(value);
}

/** Minutes since midnight. Returns NaN for malformed input, so callers must guard. */
export function minutesOfDay(time: LocalTime): number {
  if (!isLocalTime(time)) return Number.NaN;
  const [h, m] = time.split(':').map(Number) as [number, number];
  return h * 60 + m;
}

export function formatMinutes(total: number): LocalTime {
  const clamped = Math.max(0, Math.min(24 * 60 - 1, Math.round(total)));
  const h = Math.floor(clamped / 60);
  const m = clamped % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

/**
 * Parts of an instant as observed in `timeZone`.
 * Uses Intl, which is available in both browsers and the Workers runtime, so there is
 * no timezone-database dependency to ship or keep current.
 */
export function zonedParts(
  instant: Date,
  timeZone: string,
): { date: IsoDate; time: LocalTime; weekday: Weekday; minutes: number } {
  const fmt = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
    weekday: 'long',
  });
  const parts: Record<string, string> = {};
  for (const p of fmt.formatToParts(instant)) parts[p.type] = p.value;

  const date = `${parts.year}-${parts.month}-${parts.day}`;
  const time = `${parts.hour}:${parts.minute}`;
  const weekdayName = (parts.weekday ?? '').toLowerCase();
  const weekday = (WEEKDAYS.find((d) => d === weekdayName) ?? 'monday');

  return { date, time, weekday, minutes: minutesOfDay(time) };
}

/** Today's date as the school sees it. */
export function todayInZone(timeZone: string, now: Date = new Date()): IsoDate {
  return zonedParts(now, timeZone).date;
}

export function weekdayOf(date: IsoDate): Weekday {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  // A UTC-noon probe avoids any chance of the date shifting under a local offset.
  const probe = new Date(Date.UTC(y, m - 1, d, 12));
  const isoDow = probe.getUTCDay() === 0 ? 7 : probe.getUTCDay();
  const weekday = WEEKDAYS[isoDow - 1];
  if (!weekday) throw new Error(`unreachable weekday for ${date}`);
  return weekday;
}

export function addDays(date: IsoDate, days: number): IsoDate {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  const probe = new Date(Date.UTC(y, m - 1, d, 12));
  probe.setUTCDate(probe.getUTCDate() + days);
  return probe.toISOString().slice(0, 10);
}

export function daysBetween(from: IsoDate, to: IsoDate): number {
  const a = Date.parse(`${from}T12:00:00Z`);
  const b = Date.parse(`${to}T12:00:00Z`);
  return Math.round((b - a) / 86_400_000);
}

/** Monday of the ISO week containing `date`. */
export function startOfWeek(date: IsoDate): IsoDate {
  const index = WEEKDAYS.indexOf(weekdayOf(date));
  return addDays(date, -index);
}

export function weekDates(anchor: IsoDate): IsoDate[] {
  const monday = startOfWeek(anchor);
  return Array.from({ length: 7 }, (_, i) => addDays(monday, i));
}

/**
 * The UTC instant at which `date` `time` occurs in `timeZone`.
 *
 * Intl gives us zone -> parts but not parts -> zone, so this inverts numerically:
 * guess UTC, measure the offset the zone actually applied, correct, and confirm.
 * Two corrections settle every real zone, including half-hour offsets such as
 * Asia/Kolkata and DST transitions. On an ambiguous or skipped local time the
 * result is the nearest valid instant rather than an exception, because a school
 * timetable must still render on a clock-change morning.
 */
export function zonedInstant(date: IsoDate, time: LocalTime, timeZone: string): Date {
  const [y, mo, d] = date.split('-').map(Number) as [number, number, number];
  const [h, mi] = time.split(':').map(Number) as [number, number];
  /** The wall-clock reading we want the zone to show, expressed as a UTC timestamp. */
  const wanted = Date.UTC(y, mo - 1, d, h, mi);

  let guess = wanted;
  for (let i = 0; i < 2; i += 1) {
    const seen = zonedParts(new Date(guess), timeZone);
    const drift = wanted - wallClockAsUtc(seen.date, seen.time);
    if (drift === 0) break;
    guess += drift;
  }
  return new Date(guess);
}

/** Reads a local date and time as though it were UTC, for offset arithmetic only. */
function wallClockAsUtc(date: IsoDate, time: LocalTime): number {
  const [y, mo, d] = date.split('-').map(Number) as [number, number, number];
  const [h, mi] = time.split(':').map(Number) as [number, number];
  return Date.UTC(y, mo - 1, d, h, mi);
}

export function formatWeekdayLabel(day: Weekday): string {
  return day.charAt(0).toUpperCase() + day.slice(1);
}

/** `08:05` -> `8:05 am`. Used in the UI only; storage always keeps `HH:MM`. */
export function formatTimeLabel(time: LocalTime): string {
  if (!isLocalTime(time)) return time;
  const [h, m] = time.split(':').map(Number) as [number, number];
  const suffix = h < 12 ? 'am' : 'pm';
  const hour12 = h % 12 === 0 ? 12 : h % 12;
  return `${hour12}:${String(m).padStart(2, '0')} ${suffix}`;
}

export type PartOfDay = 'morning' | 'afternoon' | 'evening' | 'night';

/**
 * Which greeting to show, from minutes since local midnight (`zonedParts(...).minutes`).
 *
 * Ordinary English boundaries, not anything astronomical: a school day does
 * not need sunrise and sunset, only "what somebody opening the app right now
 * would actually say".
 */
export function partOfDay(minutesSinceMidnight: number): PartOfDay {
  const m = ((minutesSinceMidnight % 1440) + 1440) % 1440; // defensive: never negative
  if (m < 5 * 60) return 'night';
  if (m < 12 * 60) return 'morning';
  if (m < 17 * 60) return 'afternoon';
  if (m < 21 * 60) return 'evening';
  return 'night';
}

export function formatDateLabel(date: IsoDate, timeZone: string): string {
  if (!isIsoDate(date)) return date;
  return new Intl.DateTimeFormat('en-GB', {
    timeZone,
    weekday: 'short',
    day: 'numeric',
    month: 'short',
  }).format(new Date(`${date}T12:00:00Z`));
}

/** "in 25 min" / "now" / "2 h ago" — for the Today header. */
export function relativeMinutes(deltaMinutes: number): string {
  const abs = Math.abs(deltaMinutes);
  if (abs < 1) return 'now';
  const unit = abs < 60 ? `${Math.round(abs)} min` : `${Math.round((abs / 60) * 10) / 10} h`;
  return deltaMinutes > 0 ? `in ${unit}` : `${unit} ago`;
}
